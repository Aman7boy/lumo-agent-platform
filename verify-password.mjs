import { Client } from 'pg';
import crypto from 'crypto';

const c = new Client({ connectionString: process.env.DATABASE_URL });

c.connect().then(async () => {
  const stored = await c.query("SELECT password_hash FROM users WHERE email = 'amanfikadu7@gmail.com'");
  const hash = stored.rows[0].password_hash;
  
  const [prefix, saltPart, hashPart] = hash.split('$');
  console.log('Prefix:', prefix);
  console.log('Salt length:', saltPart ? saltPart.length : 0);
  console.log('Hash part length:', hashPart ? hashPart.length : 0);
  
  if (prefix === 'scrypt' && saltPart && hashPart) {
    const expected = Buffer.from(hashPart, 'base64url');
    const derived = await new Promise((resolve, reject) => {
      crypto.scrypt('NewSecurePass123!', Buffer.from(saltPart, 'base64url'), expected.length, { N: 16384, r: 8, p: 1 }, (error, key) => {
        if (error) reject(error);
        else resolve(key);
      });
    });
    const match = derived.length === expected.length && crypto.timingSafeEqual(derived, expected);
    console.log('Password verification result:', match ? 'PASS' : 'FAIL');
  } else {
    console.log('Verification skipped: invalid hash format');
  }
  c.end();
}).catch(e => { console.error(e); c.end(); });
