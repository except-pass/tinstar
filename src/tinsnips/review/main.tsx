import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import './formats.css'
import { LiveTinSnipsClient } from './liveClient'
import { TinSnipsApp } from './TinSnipsApp'

const params = new URLSearchParams(window.location.search)
const client = new LiveTinSnipsClient(params.get('scope') === 'isolated' ? 'isolated' : 'live')

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <TinSnipsApp client={client} />
  </StrictMode>,
)
