import React from 'react'
import ReactDOM from 'react-dom/client'
import './prototype.css'
import '../../src/tinsnips/tinsnips.css'
import { TinSnipsApp } from '../../src/tinsnips/TinSnipsApp'

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <TinSnipsApp />
  </React.StrictMode>,
)
