/** The ordinary agent harness never sends a real classifier request, even with configured keys. */
import { expect, setSystemTime, spyOn, test } from 'bun:test';
import type { Bot } from 'gramio';
import {
  ExpenseBotAgent,
  env,
  logMock,
  makeCtx,
  makeMockBot,
  mockAiStreamRound,
  mockExecuteTool,
  mockStreamReturn,
  mockToolCallsRound,
  resetAgentMocks,
} from './agent-test-harness';
import { checkFinancialResponse } from './financial-evidence';

const receipt = 'Expense added: 1900.00 RSD in Food on 2026-11-15. ID: 4242';
const request = 'Запиши Food 1900 RSD и вычисли разницу с лимитом 3000 RSD.';
const response = 'Записал расход 1900 RSD, дата 2026-11-15, ID 4242. Осталось 1100 RSD.';

for (const key of ['JEV_API_KEY', 'AI_GATEWAY_API_KEY'] as const) {
  test(`default harness prevents paid HTTP with ${key} configured`, async () => {
    const originalJevKey = env.JEV_API_KEY;
    const originalGatewayKey = env.AI_GATEWAY_API_KEY;
    const fetchMock = spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response('synthetic blocked request', { status: 403 }),
    );
    try {
      env.JEV_API_KEY = key === 'JEV_API_KEY' ? 'synthetic-only-key' : '';
      env.AI_GATEWAY_API_KEY = key === 'AI_GATEWAY_API_KEY' ? 'synthetic-only-key' : '';
      setSystemTime(new Date('2026-11-15T12:00:00Z'));
      resetAgentMocks();
      logMock.error.mockClear();
      mockAiStreamRound.mockReset();
      mockExecuteTool.mockImplementation(async (name) => ({
        success: true,
        output: name === 'add_expense' ? receipt : '1100.00 RSD',
      }));
      const writes = '{"amount":1900,"currency":"RSD"}';
      const calculation = '{"expression":"3000-1900","target_currency":"RSD"}';
      expect(
        checkFinancialResponse(
          response,
          [
            { name: 'add_expense', input: writes, output: receipt, success: true },
            { name: 'calculate', input: calculation, output: '1100.00 RSD', success: true },
          ],
          request,
        ),
      ).toMatchObject({ approved: true, financial: true, ambiguous: true });
      mockToolCallsRound([
        ['add_expense', writes],
        ['calculate', calculation],
      ]);
      mockStreamReturn([response]);
      const result = await new ExpenseBotAgent('synthetic-key', makeCtx()).run(
        request,
        [],
        makeMockBot() as unknown as Bot,
      );
      expect(result).toContain(receipt);
      expect(result).toContain('1100.00 RSD');
      expect(result).not.toContain('Осталось 1100 RSD');
      expect(mockAiStreamRound).toHaveBeenCalledTimes(2);
      expect(logMock.error).not.toHaveBeenCalled();
      expect(fetchMock).not.toHaveBeenCalled();
    } finally {
      env.JEV_API_KEY = originalJevKey;
      env.AI_GATEWAY_API_KEY = originalGatewayKey;
      fetchMock.mockRestore();
      setSystemTime();
    }
  });
}
