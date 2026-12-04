const express = require("express");
const { LoyaltyError } = require("./errors");
const { sanitizeActor } = require("./validators");

function createLoyaltyRouter(service) {
  const router = express.Router();
  const actorOf = req => ({ actor: sanitizeActor(req.get("X-Loyalty-Actor")) });

  const handle = (status, work) => async (req, res) => {
    try {
      const body = await work(req);
      res.status(typeof status === "function" ? status(body) : status).json(body);
    } catch (err) {
      if (err instanceof LoyaltyError) {
        return res.status(err.status).json({ error: err.message, code: err.code, details: err.details });
      }
      console.error("Error en Puntos Mágicos:", err);
      res.status(500).json({ error: "No se pudo procesar la operación de puntos", code: "INTERNAL_ERROR" });
    }
  };

  router.post("/accounts", handle(body => (body.created ? 201 : 200), req => service.createAccount(req.body, actorOf(req))));
  router.get("/balances", handle(200, () => service.listBalances()));
  router.get("/accounts/:customerId", handle(200, req => service.getAccount(req.params.customerId)));
  router.get("/accounts/:customerId/balance", handle(200, req => service.getBalance(req.params.customerId)));
  router.get("/accounts/:customerId/lots", handle(200, async req => ({ items: await service.listLots(req.params.customerId) })));
  router.get("/accounts/:customerId/movements", handle(200, req => service.listMovements(req.params.customerId, req.query)));
  router.post("/accruals", handle(body => (body.status === "CREATED" ? 201 : 200), req => service.accrue(req.body, actorOf(req))));
  router.post("/reversals", handle(body => (body.status === "REVERSED" ? 201 : 200), req => service.reverse(req.body, actorOf(req))));
  router.post("/expirations/process", handle(200, req => service.processExpirations(actorOf(req))));
  router.get("/rewards", handle(200, async req => ({ items: await service.listRewards({ activeOnly: req.query.active === "true" }) })));
  router.put("/rewards", handle(body => (body.created ? 201 : 200), req => service.saveReward(req.body, actorOf(req))));
  router.post("/redemptions", handle(body => (body.status === "CREATED" ? 201 : 200), req => service.redeem(req.body, actorOf(req))));
  router.post("/redemptions/reversals", handle(body => (body.status === "REVERSED" ? 201 : 200), req => service.reverseRedemption(req.body, actorOf(req))));
  router.get("/accounts/:customerId/redemptions", handle(200, req => service.listRedemptions(req.params.customerId, req.query)));
  router.get("/sales/:saleId/summary", handle(200, req => service.getSaleSummary(req.params.saleId)));
  router.post("/accounts/:customerId/reconcile", handle(200, req => service.reconcileCustomer(req.params.customerId, actorOf(req))));

  return router;
}

module.exports = { createLoyaltyRouter };
