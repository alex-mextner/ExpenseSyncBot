// Migration 059: preserve exact authored user text separately from display metadata.
import type { Migration } from './types';

export const chatMessageProvenanceMigrations: Migration[] = [
  {
    name: '059_chat_message_user_content',
    up: (db) => {
      // Existing decorated messages cannot be safely split, so leave their raw text unknown.
      db.exec('ALTER TABLE chat_messages ADD COLUMN user_content TEXT');
    },
  },
];
