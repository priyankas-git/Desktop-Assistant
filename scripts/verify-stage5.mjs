import { runStageVerification } from './verify-runner.mjs';

runStageVerification({
  label: 'test:stage5',
  stageFlag: 'STAGE5_VERIFY',
  exitLabel: 'Stage 5 verification process',
});
