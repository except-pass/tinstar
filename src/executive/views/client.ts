import { apiFetch } from '../../apiClient'
import type { ApiResponse } from '../../domain/api'
import type { ViewResult } from '../../shared/executiveViews'
import type { Selection } from './Editor'

export class ViewError extends Error {
  constructor(message: string, readonly status: number) { super(message) }
}

export async function request<T>(body: object, signal?: AbortSignal): Promise<T> {
  const response = await apiFetch('/api/executive-views', {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Tinstar-UI': '1' },
    body: JSON.stringify(body), signal,
  })
  if ([401, 403].includes(response.status)) throw new ViewError('Access to this report is unavailable.', response.status)
  const result: ApiResponse<T> = await response.json()
  if (!result.ok) throw new ViewError(result.error.message, response.status)
  return result.data
}

export function loadView(selection: Selection | undefined, present: boolean, refresh: boolean, signal?: AbortSignal) {
  const id = selection ? selection.saved?.id : new URL(location.href).searchParams.get('audience')
  const target = selection?.dirty ? { action: 'project', scope: selection.scope }
    : id != null ? { action: 'open', id } : { action: 'preset', name: selection?.scope.name ?? 'Executive' }
  return request<ViewResult>({ ...target, present, refresh }, signal)
}
