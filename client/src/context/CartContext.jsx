import { createContext, useContext, useState, useEffect } from 'react';
import { useParams } from 'react-router-dom';

const CartContext = createContext();
const MAX_ITEM_QUANTITY = 20;

function clampQuantity(qty) {
  const num = Math.floor(Number(qty));
  if (!Number.isFinite(num) || num < 1) return 1;
  return Math.min(num, MAX_ITEM_QUANTITY);
}

export function CartProvider({ children }) {
  const { slug } = useParams();
  const [cart, setCart] = useState(() => {
    try {
      const stored = localStorage.getItem(`cart_${slug}`);
      const parsed = stored ? JSON.parse(stored) : [];
      if (!Array.isArray(parsed)) return [];
      return parsed.map(item => ({
        ...item,
        quantity: clampQuantity(item.quantity)
      }));
    } catch (e) {
      return [];
    }
  });

  useEffect(() => {
    localStorage.setItem(`cart_${slug}`, JSON.stringify(cart));
  }, [cart, slug]);

  const addToCart = (product, quantity = 1) => {
    setCart((prev) => {
      const existing = prev.find(item => item.product.id === product.id);
      if (existing) {
        return prev.map(item => 
          item.product.id === product.id 
            ? { ...item, quantity: clampQuantity(item.quantity + quantity) }
            : item
        );
      }
      return [...prev, { product, quantity: clampQuantity(quantity) }];
    });
  };

  const removeFromCart = (productId) => {
    setCart((prev) => prev.filter(item => item.product.id !== productId));
  };

  const updateQuantity = (productId, quantity) => {
    if (quantity <= 0) {
      removeFromCart(productId);
      return;
    }
    const clamped = clampQuantity(quantity);
    setCart((prev) => prev.map(item => 
      item.product.id === productId ? { ...item, quantity: clamped } : item
    ));
  };

  const clearCart = () => setCart([]);

  const getCartTotal = () => {
    return cart.reduce((sum, item) => sum + (item.product.sellingPrice * item.quantity), 0);
  };

  return (
    <CartContext.Provider value={{ cart, addToCart, removeFromCart, updateQuantity, clearCart, getCartTotal }}>
      {children}
    </CartContext.Provider>
  );
}

export function useCart() {
  return useContext(CartContext);
}
