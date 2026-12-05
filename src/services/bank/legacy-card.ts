// Legacy bank cards carry the revision of the economic facts they display.
import type { BankTransaction } from '../../database/types';
import { escapeHtml } from '../../utils/html';
import { formatAmount } from '../currency/converter';
import { bankOriginalAmount } from './subscription-data';

export function bankCardCallback(action: string, tx: BankTransaction, ...ids: number[]): string {
  const base = [action, tx.id, ...ids].join(':');
  return tx.evidence_revision ? `${base}:v${tx.evidence_revision}` : base;
}

export function bankCardIsCurrent(tx: BankTransaction, data: string | undefined): boolean {
  const suffix = data?.split(':').at(-1);
  const revision = suffix?.startsWith('v') ? Number(suffix.slice(1)) : 0;
  return (
    Number.isSafeInteger(revision) && revision >= 0 && revision === (tx.evidence_revision ?? 0)
  );
}

export function bankCardButtons(tx: BankTransaction) {
  return {
    inline_keyboard: [
      [
        { text: '✅ Принять', callback_data: bankCardCallback('bank_confirm', tx) },
        { text: '✏️ Исправить', callback_data: bankCardCallback('bank_edit', tx) },
      ],
    ],
  };
}

export function bankCardText(
  tx: BankTransaction,
  category: string,
  bankName = 'Банковское списание',
  isLarge = false,
): string {
  const prefix = isLarge ? '⚠️ Крупная транзакция' : '💳';
  const merchant = escapeHtml(tx.merchant_normalized ?? tx.merchant ?? 'Неизвестно');
  const mccLine = tx.mcc ? `\n🏷 MCC: ${tx.mcc}` : '';
  const dateTime = tx.time ? `${tx.date} ${tx.time}` : tx.date;
  const original = bankOriginalAmount(tx);
  const settlement = formatAmount(tx.amount, tx.currency);
  const amount =
    original && (original.currency !== tx.currency || original.amount !== tx.amount)
      ? `${formatAmount(original.amount, original.currency)} (${settlement})`
      : settlement;
  return `${prefix} ${escapeHtml(bankName)} — ${amount}
📅 ${dateTime}
📍 ${merchant}
🗂 Категория: ${escapeHtml(category)}${mccLine}`;
}
