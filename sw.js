self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('fetch', () => {});   // the game is online only; this enables installing
