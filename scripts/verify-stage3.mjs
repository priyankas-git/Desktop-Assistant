import { runStageVerification } from './verify-runner.mjs';

runStageVerification({
  label: 'test:stage3',
  stageFlag: 'STAGE3_VERIFY',
  exitLabel: 'Verification process',
});
