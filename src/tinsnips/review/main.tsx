import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { resetApiBaseFromGlobal } from '../../apiClient'
import { TinSnipsApp } from './TinSnipsApp'

resetApiBaseFromGlobal()

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <TinSnipsApp />
  </StrictMode>,
)
