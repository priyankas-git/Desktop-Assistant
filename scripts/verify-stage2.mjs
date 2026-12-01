import { runStageVerification } from './verify-runner.mjs';

runStageVerification({
  label: 'test:stage2',
  stageFlag: 'STAGE2_VERIFY',
  exitLabel: 'Verification process',
});
