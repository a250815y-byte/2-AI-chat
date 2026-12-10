// 親密度・理解度・好感度のスコア管理
//
// 親密度（relationship_score）: ユーザーとキャラクターの関係の深さ
//   会話の「中身」（自己開示・話の継続・感情の共有）と「会った日数」で上がる。
//   メッセージ数や会話時間では上がらず、1日（直近24時間）の上昇に上限がある。久しぶりでも下がらない。
// 理解度（understanding_score）: AIがユーザーをどれだけ理解しているか
//   保存済みの記憶（user_memories）の量と確かさだけで決まる。会話時間は関係ない。
// 好感度（affection_score）: キャラクターの性格に基づく、ユーザーへの好意
//   同じ会話でも、キャラクターごとに重視する点が違う。失礼な態度では下がる。
//
// ここで何が起きても、チャット本体には影響しない（呼び出し側は結果を待たない）。

const DAILY_CAP = 1;            // 親密度・好感度が、直近24時間に上がる上限（100点中の点数）
const HISTORY_MAX = 100;        // 感情・関係性の記録に残す件数
const JST_MS = 9 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

const EMOTIONS = ['joy', 'sadness', 'anger', 'anxiety', 'relief', 'neutral'];

// キャラクターごとに、好感度で重視する点（0〜1）
const CHARACTER_PROFILES = {
    // つむぎ: 情に厚い。優しさと、気持ちを打ち明けてくれることを喜ぶ
    tsumugi: { warmth: 1.0, self_disclosure: 0.8, continuity: 0.4, effort: 0.3, emotion: 0.6 },
    // 蒼空: 頼りがいのある兄貴分。話を続けてくれること、頑張りや挑戦の話を喜ぶ
    aozora: { warmth: 0.7, self_disclosure: 0.6, continuity: 0.9, effort: 0.9, emotion: 0.3 },
};

// 理解度: 記憶の種類ごとの重み（事実 > 推測 > 感情）
const KIND_WEIGHT = { fact: 1.0, inference: 0.35, emotion: 0.25 };
const CATEGORY_CAP = 5;         // 1つの話題だけで稼げる上限（同じ話題を増やしても理解度は伸びない）
const UNDERSTANDING_K = 12;     // 大きいほど、理解度が上がりにくい

const clamp = (n, lo, hi) => Math.min(hi, Math.max(lo, n));
const round2 = n => Math.round(n * 100) / 100;
const num01 = v => { const n = Number(v); return Number.isFinite(n) ? clamp(n, 0, 1) : 0; };
const jstDay = ms => new Date(ms + JST_MS).toISOString().slice(0, 10);
const atMs = e => Date.parse(e && e.at);

// モデルの評価を検証・整形する（0〜1に収め、不正な値は0にする）
function cleanAssessment(a) {
    if (!a || typeof a !== 'object') return null;
    return {
        emotion: EMOTIONS.includes(a.emotion) ? a.emotion : 'neutral',
        emotion_intensity: num01(a.emotion_intensity),
        self_disclosure: num01(a.self_disclosure),
        continuity: num01(a.continuity),
        effort: num01(a.effort),
        warmth: num01(a.warmth),
        rudeness: num01(a.rudeness),
    };
}

// 理解度: 保存済みの記憶から計算する（0〜100）
function computeUnderstanding(memories) {
    const perCategory = {};
    for (const m of memories || []) {
        const w = (KIND_WEIGHT[m.kind] || 0) * clamp(Number(m.confidence) || 0, 0, 1);
        const c = m.category || 'other';
        perCategory[c] = (perCategory[c] || 0) + w;
    }
    const total = Object.values(perCategory).reduce((s, w) => s + Math.min(w, CATEGORY_CAP), 0);
    return round2(100 * (1 - Math.exp(-total / UNDERSTANDING_K)));
}

// 親密度・好感度の増減を計算する
function computeDeltas({ assessment: a, characterId, relationship, affection, history, now = Date.now() }) {
    const p = CHARACTER_PROFILES[characterId] || CHARACTER_PROFILES.tsumugi;
    const emotionDepth = a.emotion === 'neutral' ? 0 : a.emotion_intensity;

    // 会った日数（直近14日のうち、会話した日が何日あるか）。1日に何通送っても1日と数える
    const today = jstDay(now);
    const recentDays = new Set(history.filter(e => atMs(e) >= now - 14 * DAY_MS).map(e => jstDay(atMs(e))));
    recentDays.add(today);
    const regularity = Math.min(1, recentDays.size / 5);
    const firstOfDay = !history.some(e => jstDay(atMs(e)) === today);

    // 親密度: 会話の中身で上がる。上がるほど上がりにくくなる
    const room = 1 - relationship / 100;
    const quality = 0.35 * a.self_disclosure + 0.35 * a.continuity + 0.30 * emotionDepth;
    let relGain = quality * (1 - a.rudeness) * room;
    // 毎日話しに来ることへの小さな報酬（1日1回だけ）
    if (firstOfDay && a.rudeness < 0.5) relGain += 0.4 * regularity * room;

    // 好感度: キャラクターが重視する点の加重平均で上がり、失礼な態度で下がる
    const wSum = p.warmth + p.self_disclosure + p.continuity + p.effort + p.emotion;
    const positive = (p.warmth * a.warmth + p.self_disclosure * a.self_disclosure +
                      p.continuity * a.continuity + p.effort * a.effort + p.emotion * emotionDepth) / wSum;
    let affDelta = positive * (1 - a.rudeness) * (1 - affection / 100) - a.rudeness * 1.5;

    // 直近24時間の上昇上限（短時間にたくさん送っても急上昇しない）
    const since = now - DAY_MS;
    const last24 = history.filter(e => atMs(e) >= since);
    const gainedRel = last24.reduce((s, e) => s + Math.max(0, Number(e.rel) || 0), 0);
    const gainedAff = last24.reduce((s, e) => s + Math.max(0, Number(e.aff) || 0), 0);
    const rel = Math.min(relGain, Math.max(0, DAILY_CAP - gainedRel));
    const aff = affDelta > 0 ? Math.min(affDelta, Math.max(0, DAILY_CAP - gainedAff)) : affDelta;

    return { rel: round2(rel), aff: round2(aff) };
}

// スコアを更新する。assessment がなくても、理解度は記憶から再計算する。
async function updateScores({ supabase, conversationId, userId, characterId, assessment }) {
    const { data: conv, error: convError } = await supabase
        .from('conversations')
        .select('relationship_score, understanding_score, affection_score, emotional_history')
        .eq('id', conversationId)
        .maybeSingle();
    if (convError) throw convError;
    if (!conv) return;

    // 理解度: 保存済みの記憶から再計算
    const { data: memories, error: memError } = await supabase
        .from('user_memories')
        .select('kind, category, confidence')
        .eq('user_id', userId)
        .eq('character_name', characterId)
        .limit(500);
    if (memError) throw memError;
    const understanding = computeUnderstanding(memories);

    // 親密度・好感度: 会話の評価がある場合だけ更新
    let relationship = Number(conv.relationship_score) || 0;
    let affection = Number(conv.affection_score) || 0;
    const history = Array.isArray(conv.emotional_history) ? conv.emotional_history : [];
    let nextHistory = history;

    const a = cleanAssessment(assessment);
    if (a) {
        const d = computeDeltas({ assessment: a, characterId, relationship, affection, history });
        relationship = clamp(relationship + d.rel, 0, 100);
        affection = clamp(affection + d.aff, 0, 100);
        nextHistory = [...history, {
            at: new Date().toISOString(),
            emotion: a.emotion,
            intensity: round2(a.emotion_intensity),
            rel: d.rel,
            aff: d.aff,
        }].slice(-HISTORY_MAX);
    }

    const { error: updateError } = await supabase
        .from('conversations')
        .update({
            relationship_score: round2(relationship),
            understanding_score: understanding,
            affection_score: round2(affection),
            emotional_history: nextHistory,
        })
        .eq('id', conversationId);
    if (updateError) throw updateError;
}

// 最終会話日時と会話回数を更新する（メッセージのたびに呼ぶ。回数は実際のメッセージ数から数える）
async function touchConversation({ supabase, conversationId }) {
    const { count, error } = await supabase
        .from('messages')
        .select('id', { count: 'exact', head: true })
        .eq('conversation_id', conversationId)
        .eq('sender', 'user');
    if (error) throw error;

    const now = new Date().toISOString();
    const { error: updateError } = await supabase
        .from('conversations')
        .update({ last_interaction_at: now, total_interactions: count || 0, updated_at: now })
        .eq('id', conversationId);
    if (updateError) throw updateError;
}

module.exports = {
    updateScores, touchConversation,
    computeUnderstanding, computeDeltas, cleanAssessment,
    DAILY_CAP, CHARACTER_PROFILES,
};
