import {StrictMode} from 'react';
import {createRoot} from 'react-dom/client';
import App from './App.tsx';
import './index.css';
import { installChunkReloadHandler } from './services/chunkError';

// Chunk antigo após deploy: recarrega sozinho uma vez (com trava anti-loop).
installChunkReloadHandler();

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
