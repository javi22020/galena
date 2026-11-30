import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import './styles.css'
import './theme'
import { App } from './App'
import { ErrorBoundary } from './components/ErrorBoundary'
import { listenForShortcuts, loadShortcuts } from './shortcuts'

listenForShortcuts()
void loadShortcuts()
createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <ErrorBoundary>
      <App />
    </ErrorBoundary>
  </StrictMode>,
)
