import { describe, expect, it } from 'vitest';
import { buildSyncOpenTarget } from './syncOpenModel';

describe('syncOpenModel', () => {
  it('普通文件按左右相对路径拼接并默认文本比较', () => {
    const t = buildSyncOpenTarget('/L', '/R/', {
      kind: 'file',
      name: 'a.txt',
      path: 'sub/a.txt',
      sourcePath: 'sub/a.txt',
      targetPath: 'sub/a.txt',
    });
    expect(t).toMatchObject({ left: '/L/sub/a.txt', right: '/R/sub/a.txt', kind: 'text' });
  });

  it('右侧孤立项带 emptySide=left，目录与补丁扩展名分流正确', () => {
    expect(
      buildSyncOpenTarget('/L', '/R', {
        kind: 'file',
        name: 'b.png',
        path: 'b.png',
        targetPath: 'b.png',
      }),
    ).toMatchObject({ left: '/L/b.png', right: '/R/b.png', kind: 'picture', emptySide: 'left' });
    expect(buildSyncOpenTarget('/L', '/R', { kind: 'dir', name: 'd', path: 'd' })?.kind).toBe(
      'folder',
    );
    expect(
      buildSyncOpenTarget('/L', '/R', {
        kind: 'file',
        name: 'f.patch',
        path: 'f.patch',
        sourcePath: 'f.patch',
      })?.kind,
    ).toBe('text');
  });
});
