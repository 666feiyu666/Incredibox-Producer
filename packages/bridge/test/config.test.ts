import { describe, expect, it } from 'vitest';
import { join } from 'node:path';
import { LibraryDirConfigError, isPathInside, resolveLibraryDir } from '../src/config.ts';

const ROOT = join('D:', 'repo', 'Incredibox-Producer');
const OUTSIDE = join('C:', 'Users', 'tester', 'ib-library');

describe('项目库目录解析', () => {
  it('默认位置是仓库根的 .data/library', () => {
    const choice = resolveLibraryDir({ rootDir: ROOT });
    expect(choice.source).toBe('default');
    expect(choice.dir).toBe(join(ROOT, '.data', 'library'));
  });

  it('--library-dir 优先于 IC_LIBRARY_DIR', () => {
    const fromCli = resolveLibraryDir({ cli: join(OUTSIDE, 'cli'), env: join(OUTSIDE, 'env'), rootDir: ROOT });
    expect(fromCli.source).toBe('cli');
    expect(fromCli.dir).toBe(join(OUTSIDE, 'cli'));

    const fromEnv = resolveLibraryDir({ env: join(OUTSIDE, 'env'), rootDir: ROOT });
    expect(fromEnv.source).toBe('env');
    expect(fromEnv.dir).toBe(join(OUTSIDE, 'env'));
  });

  it('允许仓库内的 .data（开发期默认就在这里）', () => {
    const choice = resolveLibraryDir({ cli: join(ROOT, '.data', 'library'), rootDir: ROOT });
    expect(choice.dir).toBe(join(ROOT, '.data', 'library'));

    const dataRoot = resolveLibraryDir({ cli: join(ROOT, '.data'), rootDir: ROOT });
    expect(dataRoot.dir).toBe(join(ROOT, '.data'));

    // 开发测试库同样在 .data 下
    const devLibrary = resolveLibraryDir({ cli: join(ROOT, '.data', 'dev', 'library'), rootDir: ROOT });
    expect(devLibrary.dir).toBe(join(ROOT, '.data', 'dev', 'library'));

    // 端到端验收库也独立一份
    const e2eLibrary = resolveLibraryDir({ cli: join(ROOT, '.data', 'e2e', 'library'), rootDir: ROOT });
    expect(e2eLibrary.dir).toBe(join(ROOT, '.data', 'e2e', 'library'));
  });

  it('拒绝仓库内 .data 之外的位置（源码与配置）', () => {
    expect(() => resolveLibraryDir({ cli: ROOT, rootDir: ROOT })).toThrow(/仓库目录/);
    expect(() => resolveLibraryDir({ cli: join(ROOT, 'packages', 'host', 'src'), rootDir: ROOT })).toThrow(/仓库目录/);
    expect(() => resolveLibraryDir({ cli: join(ROOT, 'docs'), rootDir: ROOT })).toThrow(/仓库目录/);
  });

  it('拒绝构建产物目录', () => {
    expect(() => resolveLibraryDir({ cli: join(ROOT, 'dist'), rootDir: ROOT })).toThrow(/构建产物/);
    expect(() => resolveLibraryDir({ cli: join(ROOT, 'packages', 'host', 'dist'), rootDir: ROOT })).toThrow(/构建产物/);
  });

  it('相对路径报错，不回退到默认位置', () => {
    expect(() => resolveLibraryDir({ cli: 'library', rootDir: ROOT })).toThrow(LibraryDirConfigError);
  });

  it('空值报错', () => {
    expect(() => resolveLibraryDir({ cli: '   ', rootDir: ROOT })).toThrow(/空值/);
  });

  it('拒绝系统临时目录，测试可用 allowTempDirs 放行', () => {
    const tempChild = join(process.env.TEMP ?? process.env.TMP ?? '/tmp', 'ib-library-test');
    expect(() => resolveLibraryDir({ cli: tempChild, rootDir: ROOT })).toThrow(/临时目录/);
    const allowed = resolveLibraryDir({ cli: tempChild, rootDir: ROOT, allowTempDirs: true });
    expect(allowed.dir).toBe(tempChild);
  });

  it('isPathInside 判断包含关系', () => {
    expect(isPathInside(join(ROOT, 'dist'), ROOT)).toBe(true);
    expect(isPathInside(ROOT, ROOT)).toBe(true);
    expect(isPathInside(OUTSIDE, ROOT)).toBe(false);
  });
});
