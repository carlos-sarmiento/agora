// Since @oripoto/nebartva-resource 1.2.0 the package's own authority transport
// is node:https trusting only its pinned Mozilla roots, so a stubbed global
// fetch no longer reaches it. Test files that fake the authority with
// vi.stubGlobal('fetch', ...) mock the package with this helper:
//
//   vi.mock('@oripoto/nebartva-resource', async importOriginal =>
//     (await import('./fetch-authority.js')).withFetchTransport(await importOriginal()));
//
// Every Authorizer then sends through the global fetch (looked up per call),
// following no redirects like the package's transport. Production code is
// unchanged and keeps the package's default transport.
import type * as Resource from '@oripoto/nebartva-resource';

export const fetchTransport: Resource.Transport = async request => {
  const response = await fetch(request.url, {
    method: request.method, headers: request.headers, body: request.body, signal: request.signal, redirect: 'manual',
  });
  return { status: response.type === 'opaqueredirect' ? 302 : response.status, body: response.body };
};

export function withFetchTransport(actual: typeof Resource): typeof Resource {
  class Authorizer extends actual.Authorizer {
    constructor(config: Resource.ResourceConfig, options: Resource.AuthorizerOptions = {}) {
      super(config, { transport: fetchTransport, ...options });
    }
  }
  return { ...actual, Authorizer };
}
