const crypto = require("crypto");
const path = require("path");
const { DatabaseSync } = require("node:sqlite");

const [, , username, displayName, password] = process.argv;

if (!username || !displayName || !password || password.length < 8) {
  console.log('Usage: node create-manager.js <username> "<Display Name>" "<password, 8+ characters>"');
  process.exit(1);
}

const db = new DatabaseSync(path.join(__dirname, "futsal.db"));
db.exec(`
  CREATE TABLE IF NOT EXISTS managers (
    id           INTEGER PRIMARY KEY AUTOINCREMENT,
    username     TEXT NOT NULL UNIQUE,
    display_name TEXT NOT NULL,
    salt         TEXT NOT NULL,
    hash         TEXT NOT NULL
  )
`);

const salt = crypto.randomBytes(16).toString("hex");
const hash = crypto.scryptSync(password, salt, 64).toString("hex");

// Creates the manager, or updates the password if the username already exists
db.prepare(
  `INSERT INTO managers (username, display_name, salt, hash) VALUES (?, ?, ?, ?)
   ON CONFLICT(username) DO UPDATE SET
     display_name = excluded.display_name, salt = excluded.salt, hash = excluded.hash`
).run(username.trim().toLowerCase(), displayName.trim(), salt, hash);

console.log(`Manager "${username.trim().toLowerCase()}" saved.`);