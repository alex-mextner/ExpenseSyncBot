// Explicit private bootstrap: dry-run opens SQLite read-only and prints aggregate counts only.
import { Database } from 'bun:sqlite';
import { readFile } from 'node:fs/promises';
import { isAbsolute, relative, resolve } from 'node:path';
import { bootstrapBankProposals } from '../src/services/bank/proposal-bootstrap';

function argument(name:string):string|undefined {
  const index=process.argv.indexOf(name);
  return index<0?undefined:process.argv[index+1];
}
const inputPath=argument('--input');
const databasePath=argument('--database');
if (!inputPath || !databasePath || !isAbsolute(inputPath) || !isAbsolute(databasePath)) {
  process.stderr.write('Usage: bun scripts/bootstrap-bank-proposals.ts --input /private/reviewed.json --database /absolute/expenses.db [--apply]\n');
  process.exit(2);
}
const inside=relative(resolve(import.meta.dir,'..'),resolve(inputPath));
if (!inside.startsWith('..')) {
  process.stderr.write('Keep private bootstrap input outside the repository.\n');
  process.exit(2);
}
const apply=process.argv.includes('--apply');
const db=new Database(databasePath,{readonly:!apply,strict:true});
try {
  const raw:unknown=JSON.parse(await readFile(inputPath,'utf8'));
  const result=bootstrapBankProposals(db,raw,apply);
  process.stdout.write(JSON.stringify(result)+'\n');
} catch (error) {
  process.stderr.write(error instanceof SyntaxError ? 'Bootstrap input is not valid JSON\n' :
    (error instanceof Error?error.message:'Bootstrap validation failed')+'\n');
  process.exitCode=1;
} finally { db.close(); }
