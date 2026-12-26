import React, { useState } from 'react';
import { apiFetch } from '../services/api';

export default function SupportChat({ orders = [] }) {
  const [messages, setMessages] = useState([
    {
      sender: 'bot',
      text: 'Hi! I am Tomato Live Support. Ask me about your order status, live ETA, delay check, payment status, or cancellation eligibility.',
    },
  ]);
  const [input, setInput] = useState('');
  const [selectedOrderId, setSelectedOrderId] = useState('');
  const [sending, setSending] = useState(false);

  const sendMessage = async (e) => {
    e.preventDefault();
    const text = input.trim();
    if (!text || sending) return;

    setMessages((prev) => [...prev, { sender: 'user', text }]);
    setInput('');
    setSending(true);

    try {
      const res = await apiFetch('/api/support/chat', {
        method: 'POST',
        body: JSON.stringify({
          message: text,
          ...(selectedOrderId ? { orderId: selectedOrderId } : {}),
        }),
      });
      const { reply, delayClassification, source } = res.data;
      setMessages((prev) => [
        ...prev,
        {
          sender: 'bot',
          text: reply,
          meta: { delayLevel: delayClassification?.level, source },
        },
      ]);
    } catch (err) {
      setMessages((prev) => [
        ...prev,
        { sender: 'bot', text: `Sorry, I ran into an error: ${err.message}` },
      ]);
    } finally {
      setSending(false);
    }
  };

  return (
    <div className="card">
      <div className="section-header">
        <div>
          <h2 className="section-title">AI Customer Support</h2>
          <p className="muted small">Answers grounded directly in live PostgreSQL order records.</p>
        </div>
        {orders.length > 0 && (
          <select
            id="support-order-select"
            name="orderId"
            aria-label="Select order for support"
            className="select"
            style={{ maxWidth: 260 }}
            value={selectedOrderId}
            onChange={(e) => setSelectedOrderId(e.target.value)}
          >
            <option value="">Latest order (auto-detect)</option>
            {orders.map((o) => (
              <option key={o.id} value={o.id}>
                {o.order_number} — {o.status}
              </option>
            ))}
          </select>
        )}
      </div>

      <div className="chat-messages">
        {messages.map((m, idx) => (
          <div key={idx} className={`chat-bubble ${m.sender}`}>
            <div>{m.text}</div>
            {m.meta && (
              <div className="small muted" style={{ marginTop: '0.35rem', fontSize: '0.72rem' }}>
                Source: {m.meta.source}
                {m.meta.delayLevel && m.meta.delayLevel !== 'NOT_APPLICABLE'
                  ? ` · Delay: ${m.meta.delayLevel.replace(/_/g, ' ')}`
                  : ''}
              </div>
            )}
          </div>
        ))}
        {sending && <div className="chat-bubble bot muted">Checking live order database...</div>}
      </div>

      <form className="chat-form" onSubmit={sendMessage}>
        <input
          id="support-message-input"
          name="message"
          aria-label="Support message"
          className="input"
          placeholder="e.g. Where is my order? Is it delayed?"
          value={input}
          onChange={(e) => setInput(e.target.value)}
        />
        <button type="submit" className="btn btn-primary" disabled={sending || !input.trim()}>
          Send
        </button>
      </form>
    </div>
  );
}
