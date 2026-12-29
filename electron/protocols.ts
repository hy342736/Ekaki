import { protocol } from 'electron';
import type { CoreSupervisor } from './coreSupervisor';

export function registerPrivilegedSchemes() {
  protocol.registerSchemesAsPrivileged([
    {
      scheme: 'comfy-output',
      privileges: {
        standard: true,
        secure: true,
        supportFetchAPI: true,
        corsEnabled: true,
        stream: true,
      },
    },
    {
      scheme: 'image-output',
      privileges: {
        standard: true,
        secure: true,
        supportFetchAPI: true,
        corsEnabled: true,
        stream: true,
      },
    },
    {
      scheme: 'session-ref',
      privileges: {
        standard: true,
        secure: true,
        supportFetchAPI: true,
        corsEnabled: true,
        stream: true,
      },
    },
  ]);
}

export function installMediaProtocols(core: CoreSupervisor) {
  protocol.handle('comfy-output', async (request) => {
    const parsed = new URL(request.url);
    const route =
      parsed.hostname === 'view' || parsed.pathname === '/view'
        ? `/media/comfy-output${parsed.search}`
        : `/media/comfy-output${parsed.pathname}${parsed.search}`;
    return core.proxyMedia(route);
  });

  protocol.handle('image-output', async (request) => {
    const parsed = new URL(request.url);
    const rawSegment =
      parsed.hostname === 'local'
        ? parsed.pathname.replace(/^\/+/, '')
        : parsed.hostname && parsed.pathname === '/'
          ? parsed.hostname
          : `${parsed.hostname}${parsed.pathname}`.replace(/^\/+/, '');
    const fileSegment = decodeURIComponent(rawSegment);
    return core.proxyMedia(`/media/image-output/${encodeURIComponent(fileSegment)}${parsed.search}`);
  });

  protocol.handle('session-ref', async (request) => {
    const parsed = new URL(request.url);
    const joined =
      parsed.hostname === 'local'
        ? parsed.pathname.replace(/^\/+/, '')
        : `${parsed.hostname}${parsed.pathname}`.replace(/^\/+/, '');
    const parts = joined.split('/').filter(Boolean).map(decodeURIComponent);
    if (parts.length !== 2) {
      return new Response('Bad Request', { status: 400 });
    }
    return core.proxyMedia(
      `/media/session-ref/${encodeURIComponent(parts[0])}/${encodeURIComponent(parts[1])}${parsed.search}`,
    );
  });
}
