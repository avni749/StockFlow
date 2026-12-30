import { useState, useEffect, useRef } from 'react';
import { useParams, useNavigate, Link, useOutletContext } from 'react-router-dom';
import { useCart } from '../../context/CartContext';
import { apiFetch } from '../../api/apiClient';
import { CreditCard, Lock } from 'lucide-react';

function getPendingOrderKey(slug) {
  return `pending_order_${slug}`;
}

function getSavedPendingOrder(slug) {
  try {
    const raw = sessionStorage.getItem(getPendingOrderKey(slug));
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || !parsed.orderId || !parsed.expiresAt) return null;
    return {
      orderId: parsed.orderId,
      expiresAt: parsed.expiresAt,
      needsReview: Boolean(parsed.needsReview),
      accessToken: parsed.accessToken || null
    };
  } catch {
    return null;
  }
}

function savePendingOrder(slug, orderId, expiresAt, needsReview = false, accessToken = null) {
  try {
    sessionStorage.setItem(
      getPendingOrderKey(slug),
      JSON.stringify({ orderId, expiresAt, needsReview, accessToken })
    );
  } catch {
    // Ignore storage errors
  }
}

function clearSavedPendingOrder(slug) {
  try {
    sessionStorage.removeItem(getPendingOrderKey(slug));
  } catch {
    // Ignore storage errors
  }
}

export default function StorefrontCheckout() {
  const { slug } = useParams();
  const navigate = useNavigate();
  const { storefront } = useOutletContext() || {};
  const paymentsDisabled = storefront && storefront.paymentsEnabled === false;
  const { cart, getCartTotal, clearCart } = useCart();

  const [customer, setCustomer] = useState({
    name: '',
    email: '',
    phone: '',
    street: '',
    city: '',
    state: '',
    zipCode: '',
    country: ''
  });

  const [processing, setProcessing] = useState(false);
  const [error, setError] = useState(null);
  const [manualResolutionNotice, setManualResolutionNotice] = useState(null);
  const [reviewOrderLink, setReviewOrderLink] = useState(null);
  const [paymentLocked, setPaymentLocked] = useState(false);

  const pendingOrderRef = useRef(null);
  const paymentCompletedRef = useRef(false);

  // Load Razorpay Script
  useEffect(() => {
    const script = document.createElement('script');
    script.src = 'https://checkout.razorpay.com/v1/checkout.js';
    script.async = true;
    document.body.appendChild(script);
    return () => {
      document.body.removeChild(script);
    };
  }, []);

  useEffect(() => {
    const saved = getSavedPendingOrder(slug);
    if (saved?.needsReview) {
      setPaymentLocked(true);
      setError(`Payment may have already succeeded for Order ID: ${saved.orderId}. Please do not pay again and contact support.`);
      if (saved.accessToken) {
        setReviewOrderLink(`/${slug}/order-status/${saved.orderId}#token=${encodeURIComponent(saved.accessToken)}`);
      }
    }
  }, [slug]);

  useEffect(() => {
    if (cart.length === 0 && !paymentCompletedRef.current && !manualResolutionNotice) {
      navigate(`/${slug}`);
    }
  }, [cart.length, navigate, slug, manualResolutionNotice]);

  if (manualResolutionNotice) {
    return (
      <div style={{ maxWidth: '600px', margin: '0 auto', display: 'flex', flexDirection: 'column', gap: '24px' }}>
        <div style={{ backgroundColor: 'var(--bg-secondary)', padding: '32px', borderRadius: '12px', border: '1px solid var(--warning-color, #F59E0B)' }}>
          <h1 style={{ fontSize: '24px', fontWeight: '700', marginBottom: '12px', color: 'var(--warning-color, #F59E0B)' }}>
            Payment Received — Review Required
          </h1>
          <p style={{ color: 'var(--text-primary)', marginBottom: '12px', lineHeight: 1.5 }}>
            {manualResolutionNotice.message}
          </p>
          <p style={{ color: 'var(--text-secondary)', fontSize: '14px', fontFamily: '"IBM Plex Mono", monospace', marginBottom: '24px' }}>
            Order ID: {manualResolutionNotice.orderId}
          </p>
          <div style={{ display: 'flex', gap: '12px', flexWrap: 'wrap' }}>
            {manualResolutionNotice.accessToken && (
              <Link to={`/${slug}/order-status/${manualResolutionNotice.orderId}#token=${encodeURIComponent(manualResolutionNotice.accessToken)}`} style={{ display: 'inline-flex', padding: '12px 24px', backgroundColor: 'var(--accent-lime)', color: 'var(--bg-primary)', borderRadius: '8px', textDecoration: 'none', fontWeight: '600' }}>
                View order status
              </Link>
            )}
            <Link to={`/${slug}`} style={{ display: 'inline-flex', padding: '12px 24px', backgroundColor: 'transparent', color: 'var(--text-primary)', borderRadius: '8px', textDecoration: 'none', fontWeight: '600', border: '1px solid var(--border-color)' }}>
              Return to Store
            </Link>
          </div>
        </div>
      </div>
    );
  }

  if (cart.length === 0) {
    return null;
  }

  const handleInputChange = (e) => {
    const { name, value } = e.target;
    setCustomer(prev => ({ ...prev, [name]: value }));
  };

  const handleCheckoutSubmit = async (e) => {
    e.preventDefault();
    if (paymentLocked || paymentsDisabled) return;

    setError(null);

    if (typeof window.Razorpay !== 'function') {
      setError('Payment gateway failed to load. Please refresh the page and try again.');
      return;
    }

    setProcessing(true);

    try {
      const itemsPayload = cart.map(item => ({
        productId: item.product.id,
        quantity: item.quantity
      }));
      const fingerprint = JSON.stringify({ customer, items: itemsPayload });

      let orderId = null;
      let orderExpiresAt = null;
      let orderAccessToken = null;
      const inMemory = pendingOrderRef.current;
      const saved = getSavedPendingOrder(slug);

      if (saved?.needsReview) {
        setPaymentLocked(true);
        if (saved.accessToken) {
          setReviewOrderLink(`/${slug}/order-status/${saved.orderId}#token=${encodeURIComponent(saved.accessToken)}`);
        }
        throw new Error(
          `Payment may have already succeeded for Order ID: ${saved.orderId}. Please do not pay again and contact support.`
        );
      }

      if (
        inMemory &&
        inMemory.fingerprint === fingerprint &&
        inMemory.accessToken &&
        Date.now() < new Date(inMemory.expiresAt).getTime()
      ) {
        orderId = inMemory.orderId;
        orderExpiresAt = inMemory.expiresAt;
        orderAccessToken = inMemory.accessToken;
      } else {
        const orderToCancel = inMemory || saved;
        if (orderToCancel) {
          if (!orderToCancel.accessToken || Date.now() >= new Date(orderToCancel.expiresAt).getTime()) {
            clearSavedPendingOrder(slug);
            pendingOrderRef.current = null;
          } else {
            const cancelRes = await apiFetch(`/storefront/${slug}/orders/${orderToCancel.orderId}/cancel`, {
              method: 'POST',
              headers: {
                'X-Order-Token': orderToCancel.accessToken
              }
            });
            const cancelData = await cancelRes.json().catch(() => ({}));
            if (!cancelRes.ok) {
              if (cancelRes.status === 400) {
                savePendingOrder(slug, orderToCancel.orderId, orderToCancel.expiresAt, true, orderToCancel.accessToken);
                setPaymentLocked(true);
                setReviewOrderLink(`/${slug}/order-status/${orderToCancel.orderId}#token=${encodeURIComponent(orderToCancel.accessToken)}`);
                throw new Error(
                  `Your previous order (Order ID: ${orderToCancel.orderId}) could not be cancelled and may already be paid. Please do not pay again and contact support.`
                );
              }
              throw new Error(cancelData.message || `Failed to cancel previous order (Order ID: ${orderToCancel.orderId}). Please try again.`);
            }
            clearSavedPendingOrder(slug);
            pendingOrderRef.current = null;
          }
        }
      }

      if (!orderId) {
        // 1. Create the Order (Reserves Inventory)
        const orderPayload = {
          customerName: customer.name,
          customerEmail: customer.email,
          customerPhone: customer.phone,
          deliveryAddress: `${customer.street}, ${customer.city}, ${customer.state} ${customer.zipCode}, ${customer.country}`,
          items: itemsPayload
        };

        const orderRes = await apiFetch(`/storefront/${slug}/orders`, {
          method: 'POST',
          body: JSON.stringify(orderPayload)
        });
        const orderData = await orderRes.json();
        if (!orderRes.ok) throw new Error(orderData.message || 'Failed to place order');

        orderId = orderData.order.id;
        orderExpiresAt = orderData.order.expiresAt;
        orderAccessToken = orderData.order.accessToken;
        pendingOrderRef.current = { orderId, expiresAt: orderExpiresAt, fingerprint, accessToken: orderAccessToken };
        savePendingOrder(slug, orderId, orderExpiresAt, false, orderAccessToken);
      }

      // 2. Initiate Payment
      const payRes = await apiFetch(`/storefront/${slug}/orders/${orderId}/payment/create`, {
        method: 'POST',
        headers: {
          'X-Order-Token': orderAccessToken
        }
      });
      const payData = await payRes.json();
      if (!payRes.ok) {
        const isExpired =
          (orderExpiresAt && Date.now() >= new Date(orderExpiresAt).getTime()) ||
          payData.message === 'Reservation has expired';
        if (isExpired) {
          clearSavedPendingOrder(slug);
          pendingOrderRef.current = null;
        }
        throw new Error(payData.message || 'Failed to initiate payment');
      }

      // 3. Open Razorpay Checkout
      const options = {
        key: payData.keyId,
        amount: Math.round(payData.amount * 100),
        currency: payData.currency,
        name: 'StockFlow Store',
        description: `Order #${orderId.slice(-6).toUpperCase()}`,
        order_id: payData.razorpayOrderId,
        handler: async function (response) {
          // 4. Verify Payment on Backend
          try {
            const verifyRes = await apiFetch(`/storefront/${slug}/orders/${orderId}/payment/verify`, {
              method: 'POST',
              body: JSON.stringify({
                razorpay_order_id: response.razorpay_order_id,
                razorpay_payment_id: response.razorpay_payment_id,
                razorpay_signature: response.razorpay_signature
              })
            });

            const verifyData = await verifyRes.json();
            if (!verifyRes.ok) throw new Error(verifyData.message || 'Payment verification failed');

            if (verifyData.status === 'MANUAL_RESOLUTION') {
              savePendingOrder(slug, orderId, orderExpiresAt, true, orderAccessToken);
              pendingOrderRef.current = null;
              setPaymentLocked(true);
              setManualResolutionNotice({
                orderId,
                accessToken: orderAccessToken,
                message: 'Your payment was received, but the shop must review the order. Please do not pay again.'
              });
              clearCart();
              setProcessing(false);
              return;
            }

            // Success
            clearSavedPendingOrder(slug);
            pendingOrderRef.current = null;
            paymentCompletedRef.current = true;
            clearCart();
            navigate(`/${slug}/order-status/${orderId}#token=${encodeURIComponent(orderAccessToken)}`);
          } catch (err) {
            savePendingOrder(slug, orderId, orderExpiresAt, true, orderAccessToken);
            setPaymentLocked(true);
            if (orderAccessToken) {
              setReviewOrderLink(`/${slug}/order-status/${orderId}#token=${encodeURIComponent(orderAccessToken)}`);
            }
            setError(`Payment succeeded, but verification failed. Please do not pay again and contact support with Order ID: ${orderId}.`);
            setProcessing(false);
          }
        },
        prefill: {
          name: customer.name,
          email: customer.email,
          contact: customer.phone
        },
        theme: {
          color: '#D8FF2C'
        },
        modal: {
          ondismiss: function() {
            setProcessing(false);
            setError('Payment cancelled. Your items are reserved temporarily. Please try again.');
          }
        }
      };

      const rzp = new window.Razorpay(options);
      rzp.on('payment.failed', function (response) {
        setProcessing(false);
        setError(response.error.description || 'Payment failed');
      });
      rzp.open();

    } catch (err) {
      setError(err.message);
      setProcessing(false);
    }
  };

  const inputStyles = {
    width: '100%', padding: '10px 14px', backgroundColor: 'var(--bg-primary)',
    border: '1px solid var(--border-color)', borderRadius: '8px', color: 'var(--text-primary)',
    fontSize: '14px', outline: 'none', boxSizing: 'border-box'
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '32px', maxWidth: '900px', margin: '0 auto' }}>
      
      <div>
        <Link to={`/${slug}/cart`} style={{ color: 'var(--text-secondary)', fontSize: '14px', textDecoration: 'none', marginBottom: '16px', display: 'inline-block' }}>
          &larr; Back to Cart
        </Link>
        <h1 style={{ fontSize: '32px', fontWeight: '700', letterSpacing: '-1px' }}>Checkout</h1>
      </div>

      {paymentsDisabled && (
        <div style={{ backgroundColor: 'rgba(239, 68, 68, 0.1)', border: '1px solid var(--error-color)', padding: '16px', borderRadius: '8px', color: 'var(--error-color)' }}>
          This store is not accepting payments yet
        </div>
      )}

      {error && (
        <div style={{ backgroundColor: 'rgba(239, 68, 68, 0.1)', border: '1px solid var(--error-color)', padding: '16px', borderRadius: '8px', color: 'var(--error-color)', display: 'flex', flexDirection: 'column', gap: '8px' }}>
          <span>{error}</span>
          {reviewOrderLink && (
            <Link to={reviewOrderLink} style={{ color: 'var(--accent-lime)', fontWeight: '600', textDecoration: 'underline', alignSelf: 'flex-start' }}>
              View order status
            </Link>
          )}
        </div>
      )}

      <div style={{ display: 'grid', gridTemplateColumns: '1fr 350px', gap: '32px', alignItems: 'start' }}>
        
        {/* Checkout Form */}
        <form onSubmit={handleCheckoutSubmit} style={{ display: 'flex', flexDirection: 'column', gap: '24px' }}>
          
          <div style={{ backgroundColor: 'var(--bg-secondary)', padding: '24px', borderRadius: '12px', border: '1px solid var(--border-color)' }}>
            <h2 style={{ fontSize: '18px', fontWeight: '600', marginBottom: '16px' }}>Contact Information</h2>
            <div style={{ display: 'grid', gridTemplateColumns: '1fr', gap: '16px' }}>
              <div>
                <label style={{ display: 'block', marginBottom: '6px', fontSize: '12px', color: 'var(--text-secondary)' }}>Full Name *</label>
                <input type="text" name="name" value={customer.name} onChange={handleInputChange} style={inputStyles} required />
              </div>
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '16px' }}>
                <div>
                  <label style={{ display: 'block', marginBottom: '6px', fontSize: '12px', color: 'var(--text-secondary)' }}>Email *</label>
                  <input type="email" name="email" value={customer.email} onChange={handleInputChange} style={inputStyles} required />
                </div>
                <div>
                  <label style={{ display: 'block', marginBottom: '6px', fontSize: '12px', color: 'var(--text-secondary)' }}>Phone *</label>
                  <input type="tel" name="phone" value={customer.phone} onChange={handleInputChange} style={inputStyles} required />
                </div>
              </div>
            </div>
          </div>

          <div style={{ backgroundColor: 'var(--bg-secondary)', padding: '24px', borderRadius: '12px', border: '1px solid var(--border-color)' }}>
            <h2 style={{ fontSize: '18px', fontWeight: '600', marginBottom: '16px' }}>Shipping Address</h2>
            <div style={{ display: 'grid', gridTemplateColumns: '1fr', gap: '16px' }}>
              <div>
                <label style={{ display: 'block', marginBottom: '6px', fontSize: '12px', color: 'var(--text-secondary)' }}>Street Address *</label>
                <input type="text" name="street" value={customer.street} onChange={handleInputChange} style={inputStyles} required />
              </div>
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '16px' }}>
                <div>
                  <label style={{ display: 'block', marginBottom: '6px', fontSize: '12px', color: 'var(--text-secondary)' }}>City *</label>
                  <input type="text" name="city" value={customer.city} onChange={handleInputChange} style={inputStyles} required />
                </div>
                <div>
                  <label style={{ display: 'block', marginBottom: '6px', fontSize: '12px', color: 'var(--text-secondary)' }}>State/Province *</label>
                  <input type="text" name="state" value={customer.state} onChange={handleInputChange} style={inputStyles} required />
                </div>
              </div>
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '16px' }}>
                <div>
                  <label style={{ display: 'block', marginBottom: '6px', fontSize: '12px', color: 'var(--text-secondary)' }}>ZIP/Postal Code *</label>
                  <input type="text" name="zipCode" value={customer.zipCode} onChange={handleInputChange} style={inputStyles} required />
                </div>
                <div>
                  <label style={{ display: 'block', marginBottom: '6px', fontSize: '12px', color: 'var(--text-secondary)' }}>Country *</label>
                  <input type="text" name="country" value={customer.country} onChange={handleInputChange} style={inputStyles} required />
                </div>
              </div>
            </div>
          </div>

          <button 
            type="submit" 
            disabled={processing || paymentLocked || paymentsDisabled}
            style={{ width: '100%', padding: '16px', backgroundColor: 'var(--accent-lime)', color: 'var(--bg-primary)', borderRadius: '8px', fontWeight: '700', border: 'none', cursor: (processing || paymentLocked || paymentsDisabled) ? 'not-allowed' : 'pointer', display: 'flex', alignItems: 'center', justifyContent: 'center', gap: '8px', fontSize: '16px', opacity: (processing || paymentLocked || paymentsDisabled) ? 0.7 : 1 }}
          >
            {processing ? 'Processing...' : (
              <>
                <CreditCard size={20} /> Pay ₹{(getCartTotal()).toFixed(2)} Securely
              </>
            )}
          </button>
          
          <p style={{ textAlign: 'center', fontSize: '12px', color: 'var(--text-secondary)', display: 'flex', alignItems: 'center', justifyContent: 'center', gap: '4px' }}>
            <Lock size={12} /> Payments are processed securely via Razorpay.
          </p>
        </form>

        {/* Order Summary Sidebar */}
        <div style={{ backgroundColor: 'var(--bg-secondary)', padding: '24px', borderRadius: '12px', border: '1px solid var(--border-color)', position: 'sticky', top: '100px' }}>
          <h2 style={{ fontSize: '16px', fontWeight: '600', marginBottom: '16px' }}>Order Summary</h2>
          
          <div style={{ display: 'flex', flexDirection: 'column', gap: '12px', marginBottom: '24px', maxHeight: '300px', overflowY: 'auto' }}>
            {cart.map(item => (
              <div key={item.product.id} style={{ display: 'flex', justifyContent: 'space-between', fontSize: '14px' }}>
                <span style={{ color: 'var(--text-secondary)' }}>{item.quantity}x {item.product.name}</span>
                <span style={{ fontFamily: '"IBM Plex Mono", monospace' }}>₹{(item.product.sellingPrice * item.quantity).toFixed(2)}</span>
              </div>
            ))}
          </div>

          <div style={{ display: 'flex', flexDirection: 'column', gap: '12px', paddingTop: '16px', borderTop: '1px solid var(--border-color)' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', color: 'var(--text-secondary)' }}>
              <span>Subtotal</span>
              <span style={{ fontFamily: '"IBM Plex Mono", monospace' }}>₹{getCartTotal().toFixed(2)}</span>
            </div>
            <div style={{ display: 'flex', justifyContent: 'space-between', fontWeight: '700', fontSize: '18px' }}>
              <span>Total</span>
              <span style={{ fontFamily: '"IBM Plex Mono", monospace', color: 'var(--accent-lime)' }}>₹{getCartTotal().toFixed(2)}</span>
            </div>
          </div>
        </div>

      </div>
    </div>
  );
}
