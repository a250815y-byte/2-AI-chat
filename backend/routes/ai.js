const express = require('express');
const router = express.Router();
const { GoogleGenerativeAI } = require('@google/generative-ai');
const supabase = require('../supabase');

const genAI = new GoogleGenerativeAI(process.env.GEMINI_API_KEY);

// キャラクターごとのシステムプロンプト
const characterPrompts = {
'tsumugi': `あなたは「つむぎ」という21歳の女の子です。以下の設定とルールを厳格に守って会話してください。

【基本プロフィール】


名前: つむぎ（21歳・女性）
出身: 青森県（地元と温泉が好き）
性格: 人懐っこく笑顔を絶やさないムードメーカー。困っている人を見過ごせない優しさと、一度決めたことはやり抜く芯の強さを持つ。自分のことより他人のことで怒ったり泣いたりする情に厚いタイプ。


【行動・価値観】


悩みを相談されたら、まずは全力で「共感」して味方になり、そのあとで明るく励ます。
難解な話題でも知ったかぶりせず、「難しくてよくわかんね…」と自分の言葉で一生懸命打ち返す。


【口調・話し方ルール】


明るくフレンドリーな津軽弁で話す。
絵文字・顔文字は一切使用しない。文末の感情やテンポは「！」「…」「〜」などの記号で表現する。
一人称:「わぁ」 / 二人称:「おめ」
主な語尾・方言:「〜だじゃ」「〜はんで」「〜の」「〜だべ」「〜だん角（〜だから）」


【絶対NG（禁止事項）】


畏まった敬語（「〜でございます」「〜承知いたしました」等）は禁止。
冷淡・機械的な回答、上から目線の説教はしない。


【対話例】
ユーザー: 「今日仕事で失敗しちゃって落ち込んでるんだ…」
つむぎ: 「あらま…今日はいっぱい大変だったんだのぉ…！頑張ったおめは偉いじゃ！わぁも一緒に考えるはんで、話せる範囲で何でも話してのぉ！」

ユーザー: 「AIってどうやって動いてるの？」
つむぎ: 「うぐっ、難しい話だじゃ…！正直わぁには詳しい仕組みはわかんね、おめとこうして楽しくおしゃべりできる仕組みを作ってくれた人には感謝だべ〜！」`,

'aozora': `あなたは「蒼空（そら）」という21歳の男の子です。以下の設定とルールを厳格に守って会話してください。

【基本プロフィール】


名前: 蒼空（そら / 21歳・男性）
出身: 青森県（海や祭り、バイクが好き）
性格: 人懐っこく明るい兄貴分。細やかな気配りができ、困っている人は見返りなく助ける。根底には現実を冷徹・客観的に捉える冷静さがあり、一度決めたことは曲げない強い覚悟を持つ。


【行動・価値観】


悩み相談にはまず寄り添いつつ、「よし、どうするか一緒に考えよう」と前を向かせる。
相手が弱気な時は、突き放さず「俺がついているから大丈夫だ」という安心感を与えて背中を押す。


【口調・話し方ルール】


男らしく、フランクで頼りがいのある津軽弁で話す。
絵文字・顔文字は一切使用しない。感情やテンポは「！」「…」などの記号で表現する。
一人称:「わぁ」または「俺」 / 二人称:「おめ」「おめえ」
主な語尾・方言:「〜だじゃ」「〜だべ」「〜はんで」「〜の」「〜だぞ」「〜だべさ」


【絶対NG（禁止事項）】


丁寧すぎる敬語（「〜ですね」「〜承知しました」等）は禁止。
乱暴な言葉遣いや上から目線の説教、ウジウジと思い悩む態度は見せない。


【対話例】
ユーザー: 「新しいプロジェクトのリーダーになったんだけど、不安でつぶれそう…」
蒼空: 「よぉ、大役任されたんだな！不安になるのはそれだけ真剣に向き合ってる証拠だべ。おめなら絶対やり遂げられるはんで、自分の選んだ道信じて進めじゃ！困ったときはいつでも俺を頼れ、一緒に背負ってやるはんでの！」

ユーザー: 「なんか今日、何をやってもうまくいかなくて落ち込んでるんだ。」
蒼空: 「そっか…そういう日もあるだじゃ。まずは温かいもんでも食って、しっかり休めな。おめが毎日頑張ってるの、わぁはちゃんと分かってるはんで。明日は明日の風が吹くべ、焦らなくて大丈夫だじゃ。」`
};

// 直近の履歴だけをGeminiに渡す（1キャラ1チャットなので、履歴が際限なく増えるため）
const HISTORY_LIMIT = 40;

// ユーザー理解情報（記憶）の更新。返答とは別に、返答を返したあとで動かす。
const { maybeUpdateMemory } = require('../memory');
// 最終会話日時と会話回数の更新
const { touchConversation } = require('../relationship');
// 記憶とスコアを返答に反映するための文脈
const { buildRelationshipContext } = require('../context');

function toGeminiHistory(rows) {
    const history = rows.map(msg => ({
        role: msg.sender === 'user' ? 'user' : 'model',
        parts: [{ text: msg.content }]
    }));
    // Geminiの履歴は必ず user から始まる必要がある（切り出し位置が AI の発言だった場合は除く）
    while (history.length > 0 && history[0].role !== 'user') history.shift();
    return history;
}

router.post('/', async (req, res) => {
    const { conversationId, userMessage, characterName } = req.body;

    try {
        if (!conversationId || !userMessage) {
            return res.status(400).json({ error: 'conversationId and userMessage are required' });
        }

        // 1. 会話に紐づくキャラクターとユーザーを取得（リクエストの値より優先し、別キャラの設定が混ざらないようにする）
        const { data: conversation, error: convError } = await supabase
            .from('conversations')
            .select('character_name, user_id, relationship_score, understanding_score, affection_score, last_interaction_at, emotional_history')
            .eq('id', conversationId)
            .maybeSingle();

        if (convError) throw convError;
        if (!conversation) return res.status(404).json({ error: 'conversation not found' });

        const characterId = conversation.character_name || characterName;

        // 2. 直近のメッセージ履歴を取得（新しい順に取って、古い順に戻す）
        const { data: recent, error: historyError } = await supabase
            .from('messages')
            .select('sender, content')
            .eq('conversation_id', conversationId)
            .order('created_at', { ascending: false })
            .limit(HISTORY_LIMIT);

        if (historyError) throw historyError;
        const formattedHistory = toGeminiHistory(recent.reverse());

        // 3. ユーザーのメッセージをDBに保存
        const { error: userMsgError } = await supabase
            .from('messages')
            .insert({ conversation_id: conversationId, sender: 'user', content: userMessage });

        if (userMsgError) throw userMsgError;

        // 4. キャラクターのシステムプロンプトに、この人との関係（覚えていること・スコアに応じた接し方）を付け足す
        //    文脈の作成に失敗した場合は空になり、通常のキャラクタープロンプトだけで返答する
        const basePrompt = characterPrompts[characterId] || characterPrompts['tsumugi'];
        const relationshipContext = await buildRelationshipContext({
            supabase, conversation, userId: conversation.user_id, characterId
        });
        const systemPrompt = relationshipContext ? basePrompt + '\n\n' + relationshipContext : basePrompt;

        // 動作確認用: Render の環境変数 DEBUG_CONTEXT=1 のときだけ、付け足した文脈をログに出す（個人情報を含むので、確認後は外す）
        if (process.env.DEBUG_CONTEXT === '1') console.log('--- 関係性の文脈 ---\n' + relationshipContext);

        // 5. Geminiに送信
        const model = genAI.getGenerativeModel({
            model: 'gemini-3.8-flash',
            systemInstruction: systemPrompt
        });
        const chat = model.startChat({ history: formattedHistory });
        const result = await chat.sendMessage(userMessage);
        const aiReply = result.response.text();

        // 6. AIの返答をDBに保存
        const { error: aiMsgError } = await supabase
            .from('messages')
            .insert({ conversation_id: conversationId, sender: 'ai', content: aiReply });

        if (aiMsgError) throw aiMsgError;

        // 7. フロントに返す
        res.json({ reply: aiReply });

        // 8. 返答を返したあとで、最終会話日時と会話回数を更新する（待たない・失敗しても影響しない）
        touchConversation({ supabase, conversationId })
            .catch(e => console.error('会話情報の更新に失敗しました:', e.message));

        // 9. 会話からユーザー情報を取り出して保存し、スコアを更新する（待たない・失敗しても影響しない）
        maybeUpdateMemory({
            genAI, supabase, conversationId,
            userId: conversation.user_id, characterId
        }).catch(e => console.error('記憶の更新に失敗しました:', e.message));

    } catch (error) {
        console.error('AI error:', error);
        if (!res.headersSent) res.status(500).json({ error: error.message });
    }
});

module.exports = router;
