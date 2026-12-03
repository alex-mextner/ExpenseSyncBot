/** Runtime files exercised by the isolated evaluator fixture and its workflow trigger. */
export const financialClassifierFixtureFiles = [
  'scripts/evaluate-financial-classifier.ts',
  'scripts/financial-classifier-cases.ts',
  'src/services/ai/financial-response-classifier.ts',
  'src/services/ai/financial-classifier-policy.json',
  'src/services/ai/financial-execution-trace.ts',
  'src/services/ai/agent-helpers.ts',
  'src/services/ai/claude-native-content.ts',
  'src/services/ai/tool-operation-input.ts',
  'src/config/constants.ts',
  'src/services/currency/tokens.ts',
] as const;
