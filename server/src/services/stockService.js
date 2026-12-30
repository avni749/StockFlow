const InventoryState = require('../models/InventoryState');
const InventoryMovement = require('../models/InventoryMovement');

function createStockError(message, statusCode = 400) {
  const err = new Error(message);
  err.statusCode = statusCode;
  return err;
}

async function receive(tenantId, items, referenceId, session) {
  const movements = [];
  for (const item of items) {
    await InventoryState.findOneAndUpdate(
      { tenantId, productId: item.productId },
      {
        $inc: { available: item.quantity },
        $setOnInsert: { reserved: 0, sold: 0 },
      },
      { upsert: true, session, returnDocument: 'after' }
    );

    movements.push({
      tenantId,
      productId: item.productId,
      quantity: item.quantity,
      type: 'PURCHASE_RECEIVED',
      reference: referenceId,
    });
  }

  if (movements.length > 0) {
    await InventoryMovement.insertMany(movements, { session });
  }
}

async function reserve(tenantId, items, referenceId, session) {
  const movements = [];
  for (const item of items) {
    const updated = await InventoryState.findOneAndUpdate(
      { tenantId, productId: item.productId, available: { $gte: item.quantity } },
      { $inc: { available: -item.quantity, reserved: item.quantity } },
      { session, returnDocument: 'after' }
    );

    if (!updated) {
      throw createStockError(
        `Insufficient stock for product ${item.productName || item.productId}`,
        400
      );
    }

    movements.push({
      tenantId,
      productId: item.productId,
      quantity: item.quantity,
      type: 'ORDER_RESERVED',
      reference: referenceId,
    });
  }

  if (movements.length > 0) {
    await InventoryMovement.insertMany(movements, { session });
  }
}

async function release(tenantId, items, referenceId, session) {
  const movements = [];
  for (const item of items) {
    const updated = await InventoryState.findOneAndUpdate(
      { tenantId, productId: item.productId, reserved: { $gte: item.quantity } },
      { $inc: { reserved: -item.quantity, available: item.quantity } },
      { session, returnDocument: 'after' }
    );

    if (!updated) {
      throw createStockError(
        `Insufficient reserved stock to release for product ${item.productId}`,
        500
      );
    }

    movements.push({
      tenantId,
      productId: item.productId,
      quantity: item.quantity,
      type: 'ORDER_RELEASED',
      reference: referenceId,
    });
  }

  if (movements.length > 0) {
    await InventoryMovement.insertMany(movements, { session });
  }
}

async function commit(tenantId, items, referenceId, session) {
  const movements = [];
  for (const item of items) {
    const updated = await InventoryState.findOneAndUpdate(
      { tenantId, productId: item.productId, reserved: { $gte: item.quantity } },
      { $inc: { reserved: -item.quantity, sold: item.quantity } },
      { session, returnDocument: 'after' }
    );

    if (!updated) {
      throw createStockError(
        `Insufficient reserved stock to commit for product ${item.productId}`,
        500
      );
    }

    movements.push({
      tenantId,
      productId: item.productId,
      quantity: item.quantity,
      type: 'ORDER_SOLD',
      reference: referenceId,
    });
  }

  if (movements.length > 0) {
    await InventoryMovement.insertMany(movements, { session });
  }
}

module.exports = {
  receive,
  reserve,
  release,
  commit,
};
