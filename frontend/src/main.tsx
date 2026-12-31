import { createRoot } from 'react-dom/client';
import 'maplibre-gl/dist/maplibre-gl.css';
import { App } from './app/App';
import './app/app.css';

const container = document.getElementById('root');
if (container) {
  createRoot(container).render(<App />);
}
