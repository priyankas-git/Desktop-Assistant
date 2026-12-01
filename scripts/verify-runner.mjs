import { spawn } from 'child_process';
import electronPath from 'electron';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const projectRoot = path.resolve(__dirname, '..');

const VERIFICATION_FLAGS = [
  'STAGE2_VERIFY',
  'STAGE3_VERIFY',
  'STAGE4_VERIFY',
  'STAGE5_VERIFY',
  'APP_TEST_MODE',
  'MOCK_DESKTOP_ACTIONS',
];

/**
 * Launch Electron in an isolated verification environment with only the target stage flag
 * and mock desktop actions enabled, preventing any cross-stage flag leakage from process.env.
 */
export function runStageVerification({ label, stageFlag, exitLabel }) {
  const cleanEnv = { ...process.env };
  for (const flag of VERIFICATION_FLAGS) {
    delete cleanEnv[flag];
  }

  console.log(`[${label}] Launching Electron with ${stageFlag}=true (MOCK_DESKTOP_ACTIONS=true)...`);

  const child = spawn(electronPath, ['.'], {
    cwd: projectRoot,
    stdio: 'inherit',
    env: {
      ...cleanEnv,
      [stageFlag]: 'true',
      MOCK_DESKTOP_ACTIONS: 'true',
    },
  });

  child.on('exit', (code) => {
    console.log(`[${label}] ${exitLabel} exited with code ${code}`);
    process.exit(code ?? 0);
  });

  child.on('close', (code) => {
    process.exit(code ?? 0);
  });
}
