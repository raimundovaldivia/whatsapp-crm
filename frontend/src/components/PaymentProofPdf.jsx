import { useEffect, useState } from 'react';
import { ChevronLeft, ChevronRight, Download, ExternalLink } from 'lucide-react';
import { useTheme } from '../theme.js';
import { fetchPaymentProofPage } from '../utils/payment-proof-image.js';
import './PaymentProofPdf.css';

export default function PaymentProofPdf(props) {
  return <PaymentProofPdfDocument key={props.proofId} {...props} />;
}

function PaymentProofPdfDocument({ url, proofId }) {
  const { colors } = useTheme();
  const [page, setPage] = useState(1);
  const [pages, setPages] = useState(0);
  const [preview, setPreview] = useState(null);
  const [error, setError] = useState('');
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    fetchPaymentProofPage(proofId, page, controller.signal).then(result => {
      if (controller.signal.aborted) return;
      setPreview({ page, src: `data:image/png;base64,${result.png}` });
      setPages(result.pages);
    }).catch(err => {
      if (!controller.signal.aborted) setError(err.message || 'No se pudo cargar la vista previa');
    });
    return () => controller.abort();
  }, [proofId, page, attempt]);

  const changePage = next => {
    setPreview(null);
    setError('');
    setPage(next);
  };

  return (
    <div className="payment-proof-pdf" style={{ borderColor: colors.border, backgroundColor: colors.bgApp, color: colors.textPrimary }}>
      <div className="payment-proof-pdf__actions" style={{ borderColor: colors.border }}>
        {pages > 1 && <div className="payment-proof-pdf__pages" aria-label="Páginas del PDF">
          <button type="button" aria-label="Página anterior" onClick={() => changePage(page - 1)} disabled={page <= 1}><ChevronLeft size={17} /></button>
          <span aria-live="polite">{page} / {pages}</span>
          <button type="button" aria-label="Página siguiente" onClick={() => changePage(page + 1)} disabled={page >= pages}><ChevronRight size={17} /></button>
        </div>}
        <a href={url} target="_blank" rel="noopener noreferrer" style={{ borderColor: colors.border }}>
          <ExternalLink size={15} aria-hidden="true" /> Abrir PDF
        </a>
        <a href={url} download={`comprobante-${proofId}.pdf`} style={{ borderColor: colors.border }}>
          <Download size={15} aria-hidden="true" /> Descargar PDF
        </a>
      </div>
      <div className="payment-proof-pdf__viewport" role="region" aria-label="Vista previa del comprobante PDF" tabIndex={0}>
        {preview?.page === page ? (
          <img src={preview.src} alt={`Comprobante PDF, página ${page} de ${pages}`} />
        ) : (
          <div className="payment-proof-pdf__fallback">
            <div role="status">{error || 'Cargando página del comprobante…'}</div>
            {error && <button type="button" onClick={() => { setError(''); setAttempt(count => count + 1); }}>Reintentar vista previa</button>}
          </div>
        )}
      </div>
    </div>
  );
}
