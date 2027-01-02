import { AlertCircle, Check, CheckCheck, Clock } from 'lucide-react';
import { useTheme } from '../theme.js';

export default function MessageStatusIcon({ status, size = 14 }) {
  const { colors } = useTheme();
  const [Icon, label, color] = {
    sent: [Check, 'Enviado', colors.textSecondary],
    delivered: [CheckCheck, 'Entregado', colors.textSecondary],
    read: [CheckCheck, 'Leído', '#53bdeb'],
    failed: [AlertCircle, 'No enviado', colors.red],
  }[status] || [Clock, 'Pendiente de confirmación', colors.textSecondary];

  return (
    <span role="img" aria-label={label} title={label} style={{ display: 'inline-flex' }}>
      <Icon size={size} color={color} aria-hidden="true" />
    </span>
  );
}
