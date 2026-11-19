// Migration 060: preserve exact authored user text separately from display metadata.
import type { Migration } from './types';

export const chatMessageProvenanceMigrations: Migration[] = [
  {
    name: '060_chat_message_user_content',
    up: (db) => {
      // Existing decorated messages cannot be safely split, so leave their raw text unknown.
      const existing = db
        .query<{ name: string }, []>(
          "SELECT name FROM pragma_table_info('chat_messages') WHERE name = 'user_content'",
        )
        .get();
      if (!existing) db.exec('ALTER TABLE chat_messages ADD COLUMN user_content TEXT');
    },
  },
];
