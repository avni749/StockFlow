import { useState, useEffect, useCallback } from 'react';
import { useParams, useLocation, Link } from 'react-router-dom';
import { apiFetch } from '../../api/apiClient';
import { CheckCircle, Clock, XCircle, ShoppingBag, RefreshCw, Copy, Check, AlertTriangle } from 'lucide-react';

export default function StorefrontOrderStatus() {
  const { slug, orderId } = useParams();
  const location = useLocation();
  const token = new URLSearchParams(location.hash.startsWith('#') ? location.hash.slice(1) : location.hash).get('token');

  const [order, setOrder] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [copiedLink, setCopiedLink] = useState(false);

  const fetchOrder = useCallback(async () => {
    if (!token) {
      setError('This order link is incomplete. Please use the full link from your checkout.');
      setLoading(false);
      return;
    }

    try {
      setLoading(true);
      setError(null);
      const res = await apiFetch(`/storefront/${slug}/orders/${orderId}`, {
        headers: {
          'X-Order-Token': token
        }
      });
      if (!res.ok) {
        if (res.status === 404) throw new Error('Order not found');
        throw new Error('Failed to load order status');
      }
      const data = await res.json();
      setOrder(data.order);
    } catch (err) {
      setError(err.message);
    } finally {
      setLoading(false);
    }
  }, [slug, orderId, token]);

  useEffect(() => {
    fetchOrder();
  }, [fetchOrder]);

  const handleCopyLink = async () => {
    try {
      await navigator.clipboard.writeText(window.location.href);
      setCopiedLink(true);
      setTimeout(() => setCopiedLink(false), 2000);
    } catch {
      // Ignore clipboard failure
    }
  };

  if (loading) {
    return (
      <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', padding: '64px' }}>
        <div style={{ width: '40px', height: '40px', borderRadius: '50%', border: '3px solid var(--border-color)', borderTopColor: 'var(--accent-lime)', animation: 'spin 1s linear infinite' }}></div>
      </div>
    );
  }

  if (error || !order) {
    return (
      <div style={{ padding: '64px 24px', textAlign: 'center' }}>
        <h2 style={{ fontSize: '24px', color: 'var(--error-color)', marginBottom: '16px' }}>{error || 'Order not found'}</h2>
        <Link to={`/${slug}`} style={{ color: 'var(--accent-lime)', textDecoration: 'none' }}>Return to Store</Link>
      </div>
    );
  }

  const isPaid = order.status === 'PAID';
  const isCancelled = order.status === 'CANCELLED' || order.status === 'EXPIRED';
  const needsReview = Boolean(order.paymentNeedsReview);

  const headingText = needsReview
    ? 'Payment received - shop review needed'
    : isPaid
      ? 'Payment Successful!'
      : order.status === 'EXPIRED'
        ? 'Order Expired'
        : isCancelled
          ? 'Order Cancelled'
          : 'Order Pending';

  return (
    <div style={{ maxWidth: '600px', margin: '0 auto', display: 'flex', flexDirection: 'column', gap: '32px' }}>

      <div style={{ textAlign: 'center', backgroundColor: 'var(--bg-secondary)', padding: '48px 32px', borderRadius: '12px', border: '1px solid var(--border-color)' }}>
        {needsReview ? (
          <AlertTriangle size={64} color="var(--warning-color, #F59E0B)" style={{ margin: '0 auto 16px' }} />
        ) : isPaid ? (
          <CheckCircle size={64} color="var(--accent-lime)" style={{ margin: '0 auto 16px' }} />
        ) : isCancelled ? (
          <XCircle size={64} color="var(--error-color)" style={{ margin: '0 auto 16px' }} />
        ) : (
          <Clock size={64} color="var(--warning-color, #F59E0B)" style={{ margin: '0 auto 16px' }} />
        )}

        <h1 style={{ fontSize: '32px', fontWeight: '700', letterSpacing: '-1px', marginBottom: '8px' }}>
          {headingText}
        </h1>
        <p style={{ color: 'var(--text-secondary)', fontSize: '16px', marginBottom: needsReview ? '12px' : '24px' }}>
          Thank you, {order.customerName}. Your order <span style={{ fontFamily: '"IBM Plex Mono", monospace', color: 'var(--text-primary)' }}>#{String(order.id).slice(-6).toUpperCase()}</span> has been recorded.
        </p>

        {needsReview && (
          <p style={{ color: 'var(--warning-color, #F59E0B)', fontSize: '14px', marginBottom: '24px', fontWeight: '500' }}>
            Your payment was received, and the shop needs to review this order. Please do not pay again.
          </p>
        )}

        <div style={{ display: 'flex', justifyContent: 'center', gap: '12px', flexWrap: 'wrap' }}>
          <button
            type="button"
            onClick={fetchOrder}
            style={{ display: 'inline-flex', alignItems: 'center', gap: '8px', padding: '12px 20px', backgroundColor: 'transparent', color: 'var(--text-primary)', borderRadius: '8px', fontWeight: '600', border: '1px solid var(--border-color)', cursor: 'pointer' }}
          >
            <RefreshCw size={16} /> Refresh status
          </button>
          <button
            type="button"
            onClick={handleCopyLink}
            style={{ display: 'inline-flex', alignItems: 'center', gap: '8px', padding: '12px 20px', backgroundColor: 'transparent', color: 'var(--text-primary)', borderRadius: '8px', fontWeight: '600', border: '1px solid var(--border-color)', cursor: 'pointer' }}
          >
            {copiedLink ? <><Check size={16} /> Copied</> : <><Copy size={16} /> Copy order link</>}
          </button>
          <Link to={`/${slug}`} style={{ display: 'inline-flex', alignItems: 'center', gap: '8px', padding: '12px 24px', backgroundColor: 'transparent', color: 'var(--text-primary)', borderRadius: '8px', textDecoration: 'none', fontWeight: '600', border: '1px solid var(--border-color)' }}>
            <ShoppingBag size={18} /> Continue Shopping
          </Link>
        </div>
      </div>

      <div style={{ backgroundColor: 'var(--bg-secondary)', padding: '24px', borderRadius: '12px', border: '1px solid var(--border-color)' }}>
        <h2 style={{ fontSize: '18px', fontWeight: '600', marginBottom: '16px' }}>Order Details</h2>

        <div style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', paddingBottom: '16px', borderBottom: '1px solid var(--border-color)' }}>
            <span style={{ color: 'var(--text-secondary)' }}>Status</span>
            <span style={{ fontWeight: '600', color: isPaid ? 'var(--accent-lime)' : isCancelled ? 'var(--error-color)' : 'var(--warning-color, #F59E0B)' }}>
              {order.status.replace('_', ' ')}
            </span>
          </div>

          <div style={{ display: 'flex', justifyContent: 'space-between', paddingBottom: '16px', borderBottom: '1px solid var(--border-color)' }}>
            <span style={{ color: 'var(--text-secondary)' }}>Email</span>
            <span>{order.customerEmail}</span>
          </div>

          <div>
            <h3 style={{ fontSize: '14px', color: 'var(--text-secondary)', marginBottom: '12px' }}>Items</h3>
            <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
              {order.items.map((item, idx) => (
                <div key={idx} style={{ display: 'flex', justifyContent: 'space-between', fontSize: '14px' }}>
                  <span>{item.quantity}x {item.name}</span>
                  <span style={{ fontFamily: '"IBM Plex Mono", monospace' }}>₹{(item.price * item.quantity).toFixed(2)}</span>
                </div>
              ))}
            </div>
          </div>

          <div style={{ display: 'flex', justifyContent: 'space-between', paddingTop: '16px', borderTop: '1px solid var(--border-color)', fontWeight: '700', fontSize: '18px' }}>
            <span>{isPaid ? 'Total Paid' : 'Total'}</span>
            <span style={{ fontFamily: '"IBM Plex Mono", monospace', color: 'var(--accent-lime)' }}>₹{order.totalAmount.toFixed(2)}</span>
          </div>
        </div>
      </div>

    </div>
  );
}
