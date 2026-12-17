const { createClient } = require('@supabase/supabase-js');
require('dotenv').config();

const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_ROLE_KEY
);

module.exports = supabase;

console.log('--- Supabase接続確認 ---');

console.log(
  'URL:',
  process.env.SUPABASE_URL
);

console.log(
  'Key type:',
  process.env.SUPABASE_SERVICE_ROLE_KEY?.startsWith('sb_secret_')
    ? 'Secret key'
    : 'Unknown key'
);