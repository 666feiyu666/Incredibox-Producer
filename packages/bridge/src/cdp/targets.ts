export interface CdpTarget {
  id: string;
  type: string;
  title: string;
  url: string;
}

/** 只允许同一 Steam 安装目录的选版页和游戏页互相导航。 */
function steamPages(url: URL): string[] | undefined {
  if (url.protocol !== 'file:' || url.host || !/\/resources\/app\.asar\/src\/(index|app)\.html$/.test(url.pathname)) {
    return undefined;
  }
  return ['index.html', 'app.html'].map(name => new URL(name, url).href);
}

export function allowedPages(target: CdpTarget): string[] {
  return steamPages(new URL(target.url)) ?? [target.url.split(/[?#]/)[0]!];
}

/** 在 CDP target 列表里挑出「游戏主渲染页面」 */
export function pickGameTarget(targets: CdpTarget[]): CdpTarget | null {
  let simulator: CdpTarget | null = null;
  for (const target of targets) {
    if (target.type !== 'page' || !URL.canParse(target.url)) continue;
    const url = new URL(target.url);
    if (target.title === 'Incredibox' && steamPages(url)) return target;
    if (
      target.title === 'Incredibox 模拟舞台（开发用）' && url.protocol === 'http:' &&
      ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) &&
      /^\/sim\/(?:index\.html)?$/.test(url.pathname)
    ) simulator ??= target;
  }
  return simulator;
}
