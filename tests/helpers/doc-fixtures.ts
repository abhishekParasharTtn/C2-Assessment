import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

export interface FixtureOptions {
  title?: string;
  docId?: string;
  team?: string;
  date?: string;
  version?: string;
  status?: string;
  body?: string;
}

/** Builds a Markdown document with front matter; any field can be overridden or removed. */
export function makeDoc(options: FixtureOptions & { omit?: string[] } = {}): string {
  const fields: Record<string, string> = {
    title: options.title ?? 'Fixture Document',
    doc_id: options.docId ?? 'fixture-doc',
    team: options.team ?? 'all',
    date: options.date ?? '2026-01-01',
    version: options.version ?? '1.0',
    status: options.status ?? 'current',
  };
  for (const key of options.omit ?? []) delete fields[key];
  const frontMatter = Object.entries(fields)
    .map(([key, value]) => `${key}: ${value}`)
    .join('\n');
  return `---\n${frontMatter}\n---\n\n# Fixture\n\n${options.body ?? '## Section One\n\nSome text.\n\n## Section Two\n\nMore text.\n'}`;
}

export class TempDocsDir {
  private constructor(readonly root: string) {}

  static async create(): Promise<TempDocsDir> {
    return new TempDocsDir(await mkdtemp(path.join(tmpdir(), 'ska-docs-')));
  }

  async write(relativePath: string, contents: string): Promise<void> {
    const full = path.join(this.root, relativePath);
    await mkdir(path.dirname(full), { recursive: true });
    await writeFile(full, contents, 'utf8');
  }

  async delete(relativePath: string): Promise<void> {
    await rm(path.join(this.root, relativePath), { force: true });
  }

  async link(relativePath: string, target: string): Promise<void> {
    await symlink(target, path.join(this.root, relativePath));
  }

  async remove(): Promise<void> {
    await rm(this.root, { recursive: true, force: true });
  }
}
