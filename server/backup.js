// Makes a backup now: `npm run backup`. Safe while the server is running.
import { runBackup } from './db.js';

const file = runBackup();
console.log(`Backup written: ${file}`);
