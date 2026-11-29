import express from 'express';
import Database from 'better-sqlite3';

const app = express();

app.use(express.json());

app.get('/', (req, res) => {
  return res.status(200).send({ message: 'SHIPTIVITY API. Read documentation to see API docs' });
});

// Keep one database connection alive for the lifetime of the application.
const db = new Database('./clients.db');

// Close the connection when the server is terminated.
const closeDb = () => db.close();
process.on('SIGTERM', closeDb);
process.on('SIGINT', closeDb);

const VALID_STATUSES = ['backlog', 'in-progress', 'complete'];

/**
 * Validate an ID and return the matching client when it exists.
 * @param {number} id
 */
const validateId = (id) => {
  if (!Number.isSafeInteger(id) || id <= 0) {
    return {
      valid: false,
      messageObj: {
        message: 'Invalid id provided.',
        long_message: 'Id can only be a positive integer.',
      },
    };
  }

  const client = db.prepare('SELECT * FROM clients WHERE id = ? LIMIT 1').get(id);
  if (!client) {
    return {
      valid: false,
      messageObj: {
        message: 'Invalid id provided.',
        long_message: 'Cannot find client with that id.',
      },
    };
  }

  return { valid: true, client };
};

/**
 * Return all clients in swimlane and priority order.
 */
const getAllClientsInBoardOrder = () => db.prepare(`
  SELECT * FROM clients
  ORDER BY
    CASE status
      WHEN 'backlog' THEN 1
      WHEN 'in-progress' THEN 2
      WHEN 'complete' THEN 3
      ELSE 4
    END,
    priority ASC,
    id ASC
`).all();

/**
 * Get all clients. Optional filter: status.
 * GET /api/v1/clients?status={status}
 */
app.get('/api/v1/clients', (req, res) => {
  const { status } = req.query;

  if (status) {
    if (!VALID_STATUSES.includes(status)) {
      return res.status(400).send({
        message: 'Invalid status provided.',
        long_message: 'Status can only be one of the following: [backlog | in-progress | complete].',
      });
    }

    const clients = db.prepare(
      'SELECT * FROM clients WHERE status = ? ORDER BY priority ASC, id ASC'
    ).all(status);

    return res.status(200).send(clients);
  }

  return res.status(200).send(getAllClientsInBoardOrder());
});

/**
 * Get one client by ID.
 * GET /api/v1/clients/{client_id}
 */
app.get('/api/v1/clients/:id', (req, res) => {
  const id = Number(req.params.id);
  const { valid, messageObj, client } = validateId(id);

  if (!valid) {
    return res.status(400).send(messageObj);
  }

  return res.status(200).send(client);
});

/**
 * Update a client's swimlane and/or priority.
 *
 * priority = 1 is the highest priority (top of the swimlane).
 * Priorities are kept unique and consecutive within each status.
 *
 * PUT /api/v1/clients/{client_id}
 * Body (both fields optional):
 *   { "status": "backlog" | "in-progress" | "complete", "priority": 1 }
 */
app.put('/api/v1/clients/:id', (req, res) => {
  const id = Number(req.params.id);
  const { valid, messageObj, client } = validateId(id);

  if (!valid) {
    return res.status(400).send(messageObj);
  }

  const body = req.body || {};
  if (typeof body !== 'object' || Array.isArray(body)) {
    return res.status(400).send({
      message: 'Invalid request body.',
      long_message: 'Request body must be a JSON object.',
    });
  }

  const hasStatus = Object.prototype.hasOwnProperty.call(body, 'status');
  const hasPriority = Object.prototype.hasOwnProperty.call(body, 'priority');
  const { status, priority } = body;

  if (hasStatus && !VALID_STATUSES.includes(status)) {
    return res.status(400).send({
      message: 'Invalid status provided.',
      long_message: 'Status can only be one of the following: [backlog | in-progress | complete].',
    });
  }

  if (hasPriority && (!Number.isSafeInteger(priority) || priority < 1)) {
    return res.status(400).send({
      message: 'Invalid priority provided.',
      long_message: 'Priority can only be a positive integer.',
    });
  }

  // No update fields means no change.
  if (!hasStatus && !hasPriority) {
    return res.status(200).send(getAllClientsInBoardOrder());
  }

  const oldStatus = client.status;
  const newStatus = hasStatus ? status : oldStatus;

  // If only the same status is supplied, leave the card where it is.
  if (!hasPriority && newStatus === oldStatus) {
    return res.status(200).send(getAllClientsInBoardOrder());
  }

  const updateBoard = db.transaction(() => {
    // Remove the moving card from its current lane.
    const sourceLane = db.prepare(
      'SELECT * FROM clients WHERE status = ? ORDER BY priority ASC, id ASC'
    ).all(oldStatus);
    const sourceWithoutClient = sourceLane.filter(item => item.id !== id);

    // Build the destination lane without the moving card.
    const destinationLane = newStatus === oldStatus
      ? sourceWithoutClient
      : db.prepare(
          'SELECT * FROM clients WHERE status = ? ORDER BY priority ASC, id ASC'
        ).all(newStatus);

    // An explicit priority inserts at that position. If it is beyond the
    // end of the lane, append the card. A status-only move also appends.
    const insertionIndex = hasPriority
      ? Math.min(priority - 1, destinationLane.length)
      : destinationLane.length;

    destinationLane.splice(insertionIndex, 0, {
      ...client,
      status: newStatus,
    });

    const updatePriority = db.prepare(
      'UPDATE clients SET status = ?, priority = ? WHERE id = ?'
    );

    // Close the gap in the source lane when the card changes status.
    if (newStatus !== oldStatus) {
      sourceWithoutClient.forEach((item, index) => {
        updatePriority.run(oldStatus, index + 1, item.id);
      });
    }

    // Persist the destination lane in its new order. This also updates
    // the moved card's status and makes every priority consecutive.
    destinationLane.forEach((item, index) => {
      updatePriority.run(newStatus, index + 1, item.id);
    });
  });

  // All priority changes succeed or roll back together.
  updateBoard();

  return res.status(200).send(getAllClientsInBoardOrder());
});

app.listen(3001);
console.log('app running on port ', 3001);
