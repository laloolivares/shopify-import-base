// Dashboard accounts (Supabase Auth). Run on the server; needs SUPABASE_URL and SUPABASE_SECRET_KEY.
//   node dashboard/users.js list
//   node dashboard/users.js add <email>       asks for the password (the person types their own)
//   node dashboard/users.js reset <email>     new password
//   node dashboard/users.js remove <email>    open sessions of that user last at most 8 h
require('dotenv').config({ path: process.env.DOTENV_PATH || undefined });
const readline = require('readline');
const { supabase } = require('./auth');

const MIN_LENGTH = 10;

function admin() {
  if (!process.env.SUPABASE_URL || !process.env.SUPABASE_SECRET_KEY) throw new Error('Set SUPABASE_URL and SUPABASE_SECRET_KEY');
  return supabase(process.env.SUPABASE_SECRET_KEY).auth.admin;
}
const unwrap = ({ data, error }) => { if (error) throw new Error(error.message); return data; };

async function findUser(api, email) {
  for (let page = 1; ; page++) {
    const { users } = unwrap(await api.listUsers({ page, perPage: 200 }));
    const user = users.find((u) => (u.email || '').toLowerCase() === email.toLowerCase());
    if (user || users.length < 200) return user || null;
  }
}

/** Reads a password without echoing it. Piped input (scripts) is read as one line. */
function askPassword(prompt) {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: !!process.stdin.isTTY });
    process.stdout.write(prompt);
    rl._writeToOutput = () => {};
    rl.once('line', (line) => { rl.close(); process.stdout.write('\n'); resolve(line); });
  });
}

async function run(command, email, password) {
  const api = admin();
  if (command === 'list') {
    const { users } = unwrap(await api.listUsers({ perPage: 200 }));
    return users.map((u) => u.email).join('\n') || 'No users.';
  }
  if (!email) throw new Error('Pass an email address');
  const user = await findUser(api, email);
  if (command === 'remove') {
    if (!user) throw new Error(`No user ${email}`);
    unwrap(await api.deleteUser(user.id));
    return `Removed ${email}`;
  }
  if (command !== 'add' && command !== 'reset') throw new Error('Usage: node dashboard/users.js list|add|reset|remove [email]');
  if (command === 'add' && user) throw new Error(`${email} already exists (use reset)`);
  if (command === 'reset' && !user) throw new Error(`No user ${email}`);
  const pw = password !== undefined ? password : await askPassword(`Password for ${email}: `);
  if (pw.length < MIN_LENGTH) throw new Error(`The password needs at least ${MIN_LENGTH} characters`);
  if (command === 'add') unwrap(await api.createUser({ email, password: pw, email_confirm: true }));
  else unwrap(await api.updateUserById(user.id, { password: pw }));
  return command === 'add' ? `Added ${email}` : `Password changed for ${email}`;
}

if (require.main === module) {
  run(process.argv[2], process.argv[3]).then((msg) => console.log(msg), (e) => { console.error(e.message); process.exit(1); });
}

module.exports = { run };
