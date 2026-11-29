const names = { codex: 'Codex', chrome: 'Chrome', edge: 'Edge', other: '其他程序' };
type App = keyof typeof names;
export type WindowItem = { id: string; title: string; app: App; name: string };

export function windowGroup(app: App) {
  return app === 'edge' || app === 'chrome' ? 'browser' : app;
}

export function readWindow(item: unknown): WindowItem | undefined {
  if (!item || typeof item !== 'object' || !('id' in item) || typeof item.id !== 'string' ||
      !('title' in item) || typeof item.title !== 'string' || !('app' in item) ||
      typeof item.app !== 'string' || !Object.hasOwn(names, item.app)) {
    return undefined;
  }
  const app = item.app as App;
  const name = app === 'other' && 'executable' in item && typeof item.executable === 'string' && item.executable
    ? item.executable : names[app];
  return { id: item.id, title: item.title, app, name };
}
