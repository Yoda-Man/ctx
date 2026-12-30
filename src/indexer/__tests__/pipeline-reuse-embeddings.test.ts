/**
 * A re-index embeds only the chunks whose text changed. Reuse must never show:
 * the stored index has to equal the one a full re-index would give.
 */
import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { runMigrations, getDb, getDatabase } from '../../database/index.js';
import { runIndexPipeline } from '../pipeline.js';
import { createMockEmbeddingProvider } from '../../cli/__tests__/integration/setup.js';

let dir: string;
let projectId: string;
let embedded: string[];

const provider = () => {
  const mock = createMockEmbeddingProvider();
  return {
    ...mock,
    embedBatch: (texts: string[]) => {
      embedded.push(...texts);
      return mock.embedBatch(texts);
    },
  };
};

async function index(options: { model?: string; force?: boolean } = {}) {
  embedded = [];
  let reused: unknown;
  const progress: number[] = [];
  const result = await runIndexPipeline({
    projectPath: dir,
    projectName: dir,
    projectId,
    embeddingProvider: provider(),
    embeddingModel: options.model ?? 'model-a',
    embeddingDimensions: 1024,
    useStaging: options.force ?? true,
    onProgress: (stage, processed) => { if (stage === 'embedding') progress.push(processed); },
    onStageComplete: (stage, stats) => { if (stage === 'embedding') reused = stats.details?.reused; },
  });
  projectId = result.projectId;
  return { ...result, reused, progress };
}

const rows = () =>
  getDb()
    .prepare('SELECT file_path, content, embedding, start_line, end_line FROM chunks WHERE project_id = ? ORDER BY rowid')
    .all(projectId);

beforeAll(() => runMigrations());

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'ctx-reuse-'));
  projectId = undefined as unknown as string;
  for (const name of ['a', 'b', 'c']) {
    writeFileSync(join(dir, `${name}.ts`), `export function ${name}() {\n  return '${name}';\n}\n`);
  }
  await index({ force: false });
});

afterEach(() => {
  vi.restoreAllMocks();
  getDatabase().deleteProject(projectId);
  rmSync(dir, { recursive: true, force: true });
});

describe('re-indexing reuses unchanged embeddings', () => {
  it('embeds nothing when nothing changed, and stores the same index', async () => {
    const before = rows();
    const result = await index();
    expect(embedded).toEqual([]);
    expect(result.reused).toBe(before.length);
    expect(result.progress.at(-1)).toBe(before.length);
    expect(rows()).toEqual(before);
  });

  it('embeds only the edited file, and the result equals a full re-index', async () => {
    writeFileSync(join(dir, 'b.ts'), `// moved down a line\nexport function b() {\n  return 'changed';\n}\n`);
    await index();
    expect(embedded.length).toBeGreaterThan(0);
    expect(embedded.every((text) => text.startsWith('b.ts\n'))).toBe(true);
    const incremental = rows();

    getDb().prepare('UPDATE projects SET index_version = NULL WHERE id = ?').run(projectId);
    const full = await index();
    expect(full.reused).toBe(0);
    expect(incremental).toEqual(rows());
  });

  it('drops a deleted file and embeds a renamed one again', async () => {
    rmSync(join(dir, 'a.ts'));
    renameSync(join(dir, 'c.ts'), join(dir, 'd.ts'));
    await index();
    expect(embedded.every((text) => text.startsWith('d.ts\n'))).toBe(true);
    expect(new Set((rows() as Array<{ file_path: string }>).map((r) => r.file_path))).toEqual(new Set(['b.ts', 'd.ts']));
  });

  it('embeds everything again for a new model', async () => {
    expect((await index({ model: 'model-b' })).reused).toBe(0);
    expect(embedded).toHaveLength(rows().length);
  });

  it('a re-index that fails while storing keeps the old model, so its vectors are not mistaken for the new one\'s', async () => {
    const before = rows();
    vi.spyOn(getDatabase(), 'insertChunksToStaging').mockImplementation(() => {
      throw new Error('disk full');
    });
    await expect(index({ model: 'model-b' })).rejects.toThrow('disk full');
    vi.restoreAllMocks();

    expect(getDatabase().getProjectById(projectId)!.embedding_model).toBe('model-a');
    expect(rows()).toEqual(before);
    expect((await index({ model: 'model-b' })).reused).toBe(0);
  });
});
