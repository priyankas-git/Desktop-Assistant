import { runStageVerification } from './verify-runner.mjs';

runStageVerification({
  label: 'test:stage4',
  stageFlag: 'STAGE4_VERIFY',
  exitLabel: 'Stage 4 verification process',
});
