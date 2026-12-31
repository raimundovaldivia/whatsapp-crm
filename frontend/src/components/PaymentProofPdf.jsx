import { Download, ExternalLink } from 'lucide-react';
import { useTheme } from '../theme.js';
import './PaymentProofPdf.css';

export default function PaymentProofPdf({ url, proofId }) {
  const { colors } = useTheme();
  const canPreview = typeof navigator !== 'undefined' && navigator.pdfViewerEnabled !== false;

  return (
    <div className="payment-proof-pdf" style={{ borderColor: colors.border, backgroundColor: colors.bgApp, color: colors.textPrimary }}>
      <div className="payment-proof-pdf__actions" style={{ borderColor: colors.border }}>
        <a href={url} target="_blank" rel="noopener noreferrer" style={{ borderColor: colors.border }}>
          <ExternalLink size={15} aria-hidden="true" /> Abrir PDF
        </a>
        <a href={url} download={`comprobante-${proofId}.pdf`} style={{ borderColor: colors.border }}>
          <Download size={15} aria-hidden="true" /> Descargar PDF
        </a>
      </div>
      {canPreview ? (
        <iframe
          className="payment-proof-pdf__frame"
          src={`${url}#view=FitH`}
          title="Vista previa del comprobante PDF"
          referrerPolicy="no-referrer"
        />
      ) : (
        <p className="payment-proof-pdf__fallback" style={{ color: colors.textSecondary }}>
          Usa Abrir PDF o Descargar PDF para ver el comprobante.
        </p>
      )}
    </div>
  );
}
