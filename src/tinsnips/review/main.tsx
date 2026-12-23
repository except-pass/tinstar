import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { resetApiBaseFromGlobal } from '../../apiClient'
import './formats.css'
import { LiveTinSnipsClient } from './liveClient'
import { SampleTinSnipsClient } from './sampleClient'
import { TinSnipsApp } from './TinSnipsApp'

resetApiBaseFromGlobal()

const sample = new URLSearchParams(window.location.search).get('sample') === '1'
const client = sample ? new SampleTinSnipsClient() : new LiveTinSnipsClient()

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <TinSnipsApp client={client} />
  </StrictMode>,
)
