// Changes one group's proposal mode only after an explicit, passing private validation report.
import { Database } from 'bun:sqlite';
import { readFile } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { z } from 'zod';
import { BankProposalsRepository } from '../src/database/repositories/bank-proposals.repository';

const value=(name:string)=>{const index=process.argv.indexOf(name);return index<0?undefined:process.argv[index+1];};
const path=value('--database');
const groupId=Number(value('--group'));
const enable=process.argv.includes('--enable');
const disable=process.argv.includes('--disable');
if (!path || !isAbsolute(path) || !Number.isSafeInteger(groupId) || groupId<=0 || enable===disable) {
  process.stderr.write('Usage: bun scripts/set-bank-proposals-mode.ts --database /absolute/expenses.db --group ID (--disable | --enable --validation-report /private/pass.json) [--timezone Europe/Belgrade]\n');
  process.exit(2);
}
const reportSchema=z.object({version:z.literal(1),groupId:z.number().int().positive(),
  rolloutGate:z.literal('pass'),validatedAt:z.string(),historyThrough:z.string().regex(/^\d{4}-\d{2}-\d{2}$/)});
try {
  if (enable) {
    const reportPath=value('--validation-report');
    if (!reportPath || !isAbsolute(reportPath)) throw new Error('A passing private validation report is required');
    const report=reportSchema.safeParse(JSON.parse(await readFile(reportPath,'utf8')));
    if (!report.success || report.data.groupId!==groupId || !Number.isFinite(Date.parse(report.data.validatedAt)) ||
      Date.parse(report.data.validatedAt)>Date.now() || Date.parse(report.data.historyThrough)>Date.now()) {
      throw new Error('Validation report does not permit enabling this group');
    }
  }
  const db=new Database(path,{strict:true});
  try {
    if (!db.query('SELECT id FROM groups WHERE id=?').get(groupId)) throw new Error('Group not found');
    const repo=new BankProposalsRepository(db);
    const timezone=value('--timezone')??repo.settings(groupId)?.timezone??'Europe/Belgrade';
    repo.setEnabled(groupId,enable,timezone);
    process.stdout.write(JSON.stringify({groupId,enabled:enable,timezone})+'\n');
  } finally {db.close();}
} catch(error) {
  process.stderr.write(error instanceof SyntaxError?'Validation report is not valid JSON\n':
    (error instanceof Error?error.message:'Mode update failed')+'\n');
  process.exitCode=1;
}
