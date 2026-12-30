// Hash-based routing: each screen is a browser history entry, so Android's back button works.

export type Route =
  | { name: 'decks' }
  | { name: 'deck'; deckId: string }
  /** `all`: past the daily answer limit. */
  | { name: 'review'; deckId: string; all?: boolean }
  | { name: 'settings' }
  /** Cards from all decks with two runner runs in between. */
  | { name: 'libraryRun' }
  /** A test run of the runner game on its own. */
  | { name: 'practiceRun' };

function parse(hash: string): Route {
  const [, screen, id, extra] = hash.replace(/^#/, '').split('/');
  if (screen === 'run') return { name: 'practiceRun' };
  if (screen === 'library') return { name: 'libraryRun' };
  if (screen === 'deck' && id) return { name: 'deck', deckId: decodeURIComponent(id) };
  if (screen === 'review' && id) return { name: 'review', deckId: decodeURIComponent(id), all: extra === 'all' };
  if (screen === 'settings') return { name: 'settings' };
  return { name: 'decks' };
}

export const router = $state({ route: parse(location.hash) });

window.addEventListener('hashchange', () => {
  router.route = parse(location.hash);
});

export function href(route: Route): string {
  switch (route.name) {
    case 'decks':
      return '#/';
    case 'deck':
      return `#/deck/${encodeURIComponent(route.deckId)}`;
    case 'review':
      return `#/review/${encodeURIComponent(route.deckId)}${route.all ? '/all' : ''}`;
    case 'settings':
      return '#/settings';
    case 'libraryRun':
      return '#/library';
    case 'practiceRun':
      return '#/run';
  }
}

export function navigate(route: Route): void {
  location.hash = href(route);
}
