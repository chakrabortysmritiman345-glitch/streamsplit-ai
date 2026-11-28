import { spawn } from 'node:child_process';
import path from 'node:path';
import type { CalculationInput, CalculationResult, WaterfallRulesGraph } from '../src/types/streamsplit.ts';

const ENGINE_PATH = path.resolve(process.cwd(), 'engine', 'waterfall.py');

export async function runPythonWaterfall(
  rulesGraph: WaterfallRulesGraph,
  inputs: CalculationInput
): Promise<CalculationResult> {
  return new Promise((resolve, reject) => {
    const child = spawn('python3', [ENGINE_PATH], {
      shell: false,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    let stdout = '';
    let stderr = '';

    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error('Python Decimal engine timed out after 10 seconds.'));
    }, 10000);

    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf-8');
    });

    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf-8');
    });

    child.on('error', (err) => {
      clearTimeout(timer);
      reject(new Error(`Failed to start Python engine: ${err.message}`));
    });

    child.on('close', (code) => {
      clearTimeout(timer);
      if (code !== 0 && !stdout.trim()) {
        reject(new Error(`Python engine exited with code ${code}: ${stderr || 'Unknown error'}`));
        return;
      }

      try {
        const parsed = JSON.parse(stdout) as {
          ok: boolean;
          result?: CalculationResult;
          error?: string;
          error_type?: string;
        };

        if (!parsed.ok || !parsed.result) {
          reject(new Error(parsed.error || `Python calculation failed (${parsed.error_type || 'Error'})`));
          return;
        }

        resolve(parsed.result);
      } catch (parseErr) {
        reject(
          new Error(
            `Invalid JSON from Python engine: ${(parseErr as Error).message}. Output: ${stdout.slice(0, 300)}`
          )
        );
      }
    });

    const payload = JSON.stringify({
      rules_graph: rulesGraph,
      inputs,
    });

    child.stdin.write(payload);
    child.stdin.end();
  });
}

export async function checkPythonEngineHealth(): Promise<{
  available: boolean;
  version: string | null;
  engine_present: boolean;
}> {
  const fs = await import('node:fs');
  const enginePresent = fs.existsSync(ENGINE_PATH);
  return new Promise((resolve) => {
    const child = spawn('python3', ['--version'], {
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      resolve({ available: false, version: null, engine_present: enginePresent });
    }, 3000);
    child.stdout.on('data', (d: Buffer) => {
      out += d.toString('utf-8');
    });
    child.stderr.on('data', (d: Buffer) => {
      out += d.toString('utf-8');
    });
    child.on('error', () => {
      clearTimeout(timer);
      resolve({ available: false, version: null, engine_present: enginePresent });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({
        available: code === 0 && enginePresent,
        version: out.trim() || null,
        engine_present: enginePresent,
      });
    });
  });
}
