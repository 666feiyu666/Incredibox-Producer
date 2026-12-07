import { describe, expect, it } from 'vitest';
import { join } from 'node:path';
import { LibraryDirConfigError, isPathInside, resolveLibraryDir } from '../src/config.ts';

const ROOT = join('D:', 'repo', 'Incredibox-Producer');
const HOME = join('C:', 'Users', 'tester');

describe('项目库目录解析', () => {
  it('默认位置是 <home>/Incredibox-Producer/library', () => {
    const choice = resolveLibraryDir({ rootDir: ROOT, home: HOME });
    expect(choice.source).toBe('default');
    expect(choice.dir).toBe(join(HOME, 'Incredibox-Producer', 'library'));
  });

  it('--library-dir 优先于 IC_LIBRARY_DIR', () => {
    const fromCli = resolveLibraryDir({
      cli: join(HOME, 'lib-cli'),
      env: join(HOME, 'lib-env'),
      rootDir: ROOT,
      home: HOME,
    });
    expect(fromCli.source).toBe('cli');
    expect(fromCli.dir).toBe(join(HOME, 'lib-cli'));

    const fromEnv = resolveLibraryDir({ env: join(HOME, 'lib-env'), rootDir: ROOT, home: HOME });
    expect(fromEnv.source).toBe('env');
    expect(fromEnv.dir).toBe(join(HOME, 'lib-env'));
  });

  it('相对路径报错，不回退到默认位置', () => {
    expect(() => resolveLibraryDir({ cli: 'library', rootDir: ROOT, home: HOME })).toThrow(LibraryDirConfigError);
  });

  it('空值报错', () => {
    expect(() => resolveLibraryDir({ cli: '   ', rootDir: ROOT, home: HOME })).toThrow(/空值/);
  });

  it('拒绝仓库与构建产物目录', () => {
    expect(() => resolveLibraryDir({ cli: ROOT, rootDir: ROOT, home: HOME })).toThrow(/仓库目录/);
    expect(() => resolveLibraryDir({ cli: join(ROOT, 'dist'), rootDir: ROOT, home: HOME })).toThrow(/构建产物/);
    expect(() => resolveLibraryDir({ cli: join(ROOT, 'packages', 'host', 'dist'), rootDir: ROOT, home: HOME })).toThrow(
      /构建产物/,
    );
  });

  it('拒绝系统临时目录，测试可用 allowTempDirs 放行', () => {
    const tempChild = join(process.env.TEMP ?? process.env.TMP ?? '/tmp', 'ib-library-test');
    expect(() => resolveLibraryDir({ cli: tempChild, rootDir: ROOT, home: HOME })).toThrow(/临时目录/);
    const allowed = resolveLibraryDir({ cli: tempChild, rootDir: ROOT, home: HOME, allowTempDirs: true });
    expect(allowed.dir).toBe(tempChild);
  });

  it('isPathInside 判断包含关系', () => {
    expect(isPathInside(join(ROOT, 'dist'), ROOT)).toBe(true);
    expect(isPathInside(ROOT, ROOT)).toBe(true);
    expect(isPathInside(HOME, ROOT)).toBe(false);
  });
});
