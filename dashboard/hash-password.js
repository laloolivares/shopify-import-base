const { hashPassword } = require('./auth');

const pw = process.argv[2];
if (!pw) {
  console.error("Usage: node dashboard/hash-password.js '<password>'");
  process.exit(1);
}
console.log(hashPassword(pw));
