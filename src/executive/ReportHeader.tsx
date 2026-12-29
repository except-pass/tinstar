import type { ExecutiveReport } from '../shared/executiveReport'
import { SymbolIcon } from './Artwork'
import { displayDate } from './Progress'

interface Props {
  report: ExecutiveReport
  paper?: boolean
  presenting?: boolean
  onPrint?: () => void
}

export function ReportHeader({ report, paper, presenting, onPrint }: Props) {
  const Brand = paper ? 'strong' : 'a'
  return <header><div className="ex-wrap">
    <Brand className="ex-brand" href={paper ? undefined : '?'} aria-label={paper ? undefined : 'Tin Star Overview'}>
      {report.brand?.logoUrl && <img src={report.brand.logoUrl} width="32" height="34" alt="" />}
      {report.brand?.name || 'Tin Star'}
    </Brand><span>Engineering</span>
    <time dateTime={report.observedAt}><SymbolIcon icon="calendar" size={18} />Snapshot <b>{displayDate(report.asOf)}</b></time>
    {!paper && !presenting && <button disabled={!onPrint} className="ex-print" aria-label="Print report" title="Print report" onClick={onPrint}>
      <SymbolIcon icon="print" size={18} />
    </button>}
  </div></header>
}
