/**
 * Leopard Courier (LCS) merchant API driver.
 * Base: https://merchantapi.leopardscourier.com/api/ (prod)
 *       https://merchantapistaging.leopardscourier.com/api/ (sandbox)
 * @module src/couriers/LeopardCourier
 */

const BaseCourier = require("./BaseCourier");
const { UNIFIED_STATUSES, PROVIDERS } = require("./constants");
const { mapLeopardStatus } = require("./statusMap");
const {
  fromProviderMessage,
  invalidCredentials,
  invalidWeight,
  invalidCity,
} = require("./errors");
const { httpRequest } = require("../utils/httpClient");
const courierLogger = require("../utils/courierLogger");
const { courierRemarksText } = require("../utils/orderContextLoader");

const DEFAULT_PROD = "https://merchantapi.leopardscourier.com/api/";
const DEFAULT_SANDBOX = "https://merchantapistaging.leopardscourier.com/api/";

/** City list is the same for every booking. Keep it across driver instances. */
const sharedCityCache = new Map();

class LeopardCourier extends BaseCourier {
  constructor(config, options) {
    super(config, options);
    this.providerName = PROVIDERS.LEOPARD;
  }

  get baseUrl() {
    const raw =
      this.config.base_url ||
      (this.isSandbox ? DEFAULT_SANDBOX : DEFAULT_PROD);
    return String(raw).endsWith("/") ? String(raw) : `${raw}/`;
  }

  credentialsPayload() {
    // Courier Integration stores the merchant API key in Login.
    const api_key =
      this.config.api_key ||
      this.config.username ||
      this.config.login ||
      null;
    const api_password = this.config.password || this.config.secret;
    if (!api_key || !api_password) {
      throw invalidCredentials(this.providerName);
    }
    return { api_key, api_password };
  }

  endpoint(path) {
    return `${this.baseUrl}${path.replace(/^\//, "")}`;
  }

  /**
   * @param {import('../utils/orderContextLoader').OrderContext} order
   */
  buildBookPacketPayload(order) {
    const settings = this.config.settings || {};
    const shipping = order.shippingAddress || {};
    const customer = order.customer || {};
    const weightGrams = Math.max(
      100,
      Math.round((Number(order.weightKg) || 0.5) * 1000),
    );
    if (weightGrams <= 0) throw invalidWeight(order.weightKg);

    const cityName = shipping.city || order.city || customer.city;
    if (!cityName && !settings.destination_city) {
      throw invalidCity(cityName);
    }

    const codAmount = Math.max(0, Math.round(Number(order.codAmount) || 0));
    const pieces = Math.max(1, Number(order.pieces) || 1);

    return {
      ...this.credentialsPayload(),
      booked_packet_weight: String(weightGrams),
      booked_packet_no_piece: String(pieces),
      booked_packet_collect_amount: String(codAmount),
      booked_packet_order_id: String(order.order_no || order._id),
      origin_city: String(settings.origin_city || "self"),
      destination_city: String(
        settings.destination_city || shipping.city_id || "self",
      ),
      shipment_name_eng: String(settings.shipment_name_eng || "self"),
      shipment_email: String(settings.shipment_email || "self"),
      shipment_phone: String(settings.shipment_phone || "self"),
      shipment_address: String(
        this.config.pickup_address ||
          settings.pickup_address ||
          settings.shipment_address ||
          "self",
      ),
      consignment_name_eng: String(
        shipping.name || customer.name || order.name || "Customer",
      )
        .trim()
        .slice(0, 50),
      consignment_email: String(
        shipping.email || order.email || customer.email || "",
      ),
      consignment_phone: String(
        shipping.phone || order.phone || customer.phone || "",
      ),
      consignment_address: String(
        shipping.address || order.address || "Address",
      ),
      special_instructions: courierRemarksText(order) || "n/a",
    };
  }

  async createShipment(order) {
    // Resolve destination city id by name when needed
    let payload = this.buildBookPacketPayload(order);
    if (payload.destination_city === "self") {
      const cityName =
        order.shippingAddress?.city || order.city || order.customer?.city;
      if (cityName) {
        const cityId = await this.resolveCityId(cityName);
        if (cityId) payload.destination_city = String(cityId);
      }
    }

    const url = this.endpoint("bookPacket/format/json/");

    courierLogger.shipmentRequest({
      provider: this.providerName,
      orderId: String(order._id),
      orderNo: order.order_no || null,
      url,
      city: order.city || order.shippingAddress?.city || null,
      request: payload,
    });

    const res = await httpRequest(url, {
      method: "POST",
      provider: this.providerName,
      body: payload,
    });

    courierLogger.shipmentResponse({
      provider: this.providerName,
      orderId: String(order._id),
      orderNo: order.order_no || null,
      httpStatus: res.status,
      response: res.data,
    });

    const statusOk =
      res.data?.status === 1 ||
      res.data?.status === "1" ||
      res.data?.status === true;

    const tracking =
      res.data?.track_number ||
      res.data?.tracking_number ||
      res.data?.cn ||
      res.data?.packet_cn ||
      res.data?.order?.track_number;

    if (!statusOk || !tracking) {
      const rawText =
        typeof res.data === "string"
          ? res.data.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim().slice(0, 240)
          : "";
      const failMsg =
        res.data?.error ||
        res.data?.message ||
        rawText ||
        (res.status >= 400
          ? `Leopard booking failed (HTTP ${res.status})`
          : "Leopard booking failed");
      courierLogger.bookingFailed({
        provider: this.providerName,
        orderId: String(order._id),
        orderNo: order.order_no || null,
        httpStatus: res.status,
        message: failMsg,
        request: payload,
        response: res.data,
      });
      throw fromProviderMessage(failMsg, {
        provider: this.providerName,
        details: {
          httpStatus: res.status,
          request: payload,
          response: res.data,
        },
        city: order.city,
        weight: order.weightKg,
        httpStatus: 422,
      });
    }

    return this.buildShipmentResult({
      success: true,
      trackingNumber: String(tracking),
      bookingReference: String(order.order_no || order._id),
      status: UNIFIED_STATUSES.BOOKED,
      statusCode: "Booked",
      codAmount: Number(payload.booked_packet_collect_amount) || 0,
      weight: Number(order.weightKg) || 0.5,
      pieces: Number(payload.booked_packet_no_piece) || 1,
      request: payload,
      response: res.data,
      message: "SUCCESS",
    });
  }

  async cancelShipment(shipment) {
    const cn = shipment.tracking_number;
    const url = this.endpoint("cancelBookedPackets/format/json/");
    const res = await httpRequest(url, {
      method: "POST",
      provider: this.providerName,
      body: {
        ...this.credentialsPayload(),
        cn_numbers: String(cn),
      },
    });

    const statusOk =
      res.data?.status === 1 ||
      res.data?.status === "1" ||
      res.data?.status === true;
    if (!statusOk) {
      throw fromProviderMessage(
        res.data?.error || res.data?.message || "Leopard cancel failed",
        { provider: this.providerName, details: res.data },
      );
    }
    return { success: true, raw: res.data };
  }

  async getTracking(trackingNo) {
    courierLogger.trackingRequest({
      provider: this.providerName,
      trackingNo,
    });

    const url = this.endpoint("trackBookedPacket/format/json/");
    const res = await httpRequest(url, {
      method: "POST",
      provider: this.providerName,
      body: {
        ...this.credentialsPayload(),
        track_numbers: String(trackingNo),
      },
    });

    courierLogger.trackingResponse({
      provider: this.providerName,
      trackingNo,
      httpStatus: res.status,
    });

    const packetList = Array.isArray(res.data?.packet_list)
      ? res.data.packet_list
      : Array.isArray(res.data?.data)
        ? res.data.data
        : [];

    const packet = packetList[0] || res.data || {};
    const details = firstArray(
      packet.Tracking_Detail,
      packet.TrackingDetail,
      packet["Tracking Detail"],
      packet.tracking_detail,
      packet.tracking_details,
      packet.booked_packet_history,
    );

    const events = details.map((ev) => {
      const mapped = mapLeopardStatus(ev);
      const description =
        ev.Status ||
        ev.status ||
        ev.TrackingDetail ||
        ev.activity ||
        "";
      return {
        status: mapped,
        description,
        location: ev.Status_With_City || ev.Recieve_Date || ev.location || ev.city || null,
        eventTime: parseLooseDate(
          ev.Activity_datetime ||
            ev.Activity_Date ||
            ev.date_time ||
            ev.datetime ||
            ev.Recieve_Date,
        ),
        raw: ev,
      };
    });

    if (!events.length && (packet.booked_packet_status || packet.status)) {
      events.push({
        status: mapLeopardStatus(packet),
        description: packet.booked_packet_status || packet.status,
        location: null,
        eventTime: null,
        raw: packet,
      });
    }

    const latest = latestLeopardEvent(events) || {
      status: UNIFIED_STATUSES.BOOKED,
      description: "",
    };
    const packetStatus = mapLeopardStatus(packet);
    const status = preferTerminalStatus(packetStatus, latest.status);
    // booked_packet_status is the booking state ("Pending"), not the live scan.
    // The website "Current Status" is the newest Tracking_Detail row.
    const liveStatus = latest.description || packet.booked_packet_status || null;

    const advice = await this.lookupShipperAdvice(trackingNo);

    return {
      trackingNumber: String(trackingNo),
      status,
      statusCode: liveStatus,
      lastStatus: liveStatus,
      events,
      raw: res.data,
      shipper_advice_status: advice?.shipper_advice_status ?? null,
      shipper_advice_id: advice?.id ?? null,
      shipper_remarks: advice?.shipper_remarks ?? null,
      shipper_advice_reason: advice?.reason ?? null,
    };
  }

  /**
   * shipperAdviceList is separate from trackBookedPacket.
   * A row with an empty shipper_advice_status means Leopard is waiting for RA or RT.
   */
  async listShipperAdvices({ trackingNumber, start = 0, length = 50 } = {}) {
    const cn = String(trackingNumber || "").trim();
    const body = {
      ...this.credentialsPayload(),
      start: Number(start) || 0,
      length: Math.min(100, Math.max(1, Number(length) || 50)),
    };
    if (cn) {
      body.Cn_number = cn;
      body.cn_number = cn;
    }
    const res = await httpRequest(this.endpoint("shipperAdviceList/format/json/"), {
      method: "POST",
      provider: this.providerName,
      timeoutMs: 20_000,
      body,
    });
    const failed =
      res.status >= 400 ||
      (res.data && String(res.data.error ?? "0") !== "0" && String(res.data.status) !== "1");
    if (failed) {
      throw fromProviderMessage(
        res.data?.error || res.data?.message || "Leopard shipper advice list failed",
        {
          provider: this.providerName,
          details: { httpStatus: res.status, response: res.data },
          httpStatus: res.status >= 400 ? res.status : 502,
        },
      );
    }
    const rows = Array.isArray(res.data?.data) ? res.data.data : [];
    return {
      total: Number(res.data?.totalrecords ?? rows.length) || rows.length,
      rows,
    };
  }

  async lookupShipperAdvice(trackingNo) {
    const cn = String(trackingNo || "").trim();
    if (!cn) return null;
    try {
      const listed = await this.listShipperAdvices({
        trackingNumber: cn,
        start: 0,
        length: 5,
      });
      const rows = listed.rows;
      const row =
        rows.find((item) => String(item?.cn_number || "").trim() === cn) ||
        rows[0] ||
        null;
      if (!row) return null;
      return {
        id: row.id ?? null,
        shipper_advice_status: row.shipper_advice_status ?? "",
        shipper_remarks: row.shipper_remarks ?? "",
        reason: row.reason ?? "",
      };
    } catch (err) {
      courierLogger.apiError({
        event: "leopard_shipper_advice_lookup_failed",
        trackingNumber: cn,
        error: err.message,
      });
      return null;
    }
  }

  /**
   * A pending Leopard row has an empty shipper_advice_status.
   * Same idea as Flaship advice/check: eligible until RA or RT is sent.
   */
  async checkShipperAdvice(trackingNumber) {
    const row = await this.lookupShipperAdvice(trackingNumber);
    if (!row) {
      return {
        eligible: false,
        message: "Leopard has no shipper advice request for this shipment.",
      };
    }
    const status = String(row.shipper_advice_status || "").trim().toUpperCase();
    // Blank or PI means the portal still shows "Shipper advise is pending".
    const open = !status || status === "PI";
    return {
      eligible: open,
      message: open
        ? "Leopard is waiting for a reattempt (RA) or a return (RT)."
        : `Advice already sent (${status}).`,
      shipper_advice_status: status,
      shipper_advice_id: row.id,
      courier_reason: row.reason || "",
      reason: row.reason || "",
    };
  }

  /**
   * POST updateShipperAdvice. Docs allow shipper_advice_status RA or RT.
   * RA = reattempt, RT = return.
   */
  async submitShipperAdvice(input = {}) {
    const cn = String(input.tracking_number || input.trackingNumber || "").trim();
    const action = String(input.status || "").trim().toUpperCase();
    const leopardStatus = action === "RETURN" ? "RT" : action === "REATTEMPT" ? "RA" : "";
    if (!cn) {
      throw fromProviderMessage("Tracking number is required", {
        provider: this.providerName,
        httpStatus: 400,
      });
    }
    if (!leopardStatus) {
      throw fromProviderMessage("status must be RETURN or REATTEMPT", {
        provider: this.providerName,
        httpStatus: 400,
      });
    }
    const row = await this.lookupShipperAdvice(cn);
    const adviceId = row?.id;
    if (adviceId == null || adviceId === "") {
      throw fromProviderMessage("Leopard advice id was not found for this CN", {
        provider: this.providerName,
        httpStatus: 400,
      });
    }
    const body = {
      ...this.credentialsPayload(),
      data: [
        {
          id: adviceId,
          cn_number: cn,
          shipper_advice_status: leopardStatus,
          shipper_remarks: String(input.remarks || "").trim(),
        },
      ],
    };
    const url = this.endpoint("updateShipperAdvice/format/json/");
    const res = await httpRequest(url, {
      method: "POST",
      provider: this.providerName,
      timeoutMs: 20_000,
      body,
    });
    const failed =
      res.status >= 400 ||
      (res.data && String(res.data.error ?? "0") !== "0" && String(res.data.status) !== "1");
    if (failed) {
      throw fromProviderMessage(
        res.data?.error || res.data?.message || "Leopard shipper advice update failed",
        {
          provider: this.providerName,
          details: { httpStatus: res.status, url, response: res.data },
          httpStatus: res.status >= 400 ? res.status : 502,
        },
      );
    }
    return {
      ...(res.data || {}),
      shipper_advice_status: leopardStatus,
      live_courier_status: leopardStatus === "RT" ? "Return" : "Reattempt",
    };
  }

  async printLabel(shipment) {
    // Leopard does not expose a universal label URL in all accounts;
    // return a portal deep-link style placeholder from settings when available.
    const settings = this.config.settings || {};
    const cn = shipment.tracking_number;
    const labelUrl =
      settings.label_url_template ?
        String(settings.label_url_template).replace("{cn}", cn)
      : null;
    return { labelUrl, raw: { tracking_number: cn } };
  }

  async validateAddress(address = {}) {
    const cities = await this.getCities();
    const cityName = String(address.city || "").toLowerCase();
    if (!cityName) return { valid: false, message: "City is required" };

    const match = cities.find(
      (c) => String(c.name || "").toLowerCase() === cityName,
    );
    if (!match) {
      return {
        valid: false,
        message: `City not served by Leopard: ${cityName}`,
      };
    }
    return {
      valid: true,
      normalized: { city: match.name, city_id: match.id },
    };
  }

  cityCacheKey() {
    try {
      const { api_key } = this.credentialsPayload();
      return `${this.baseUrl}|${api_key}`;
    } catch {
      return this.baseUrl;
    }
  }

  async getCities() {
    const cacheKey = this.cityCacheKey();
    const shared = sharedCityCache.get(cacheKey);
    if (shared?.expiresAt > Date.now()) {
      this._citiesCache = shared;
      return shared.data;
    }
    if (this._citiesCache?.expiresAt > Date.now()) {
      return this._citiesCache.data;
    }

    const url = this.endpoint("getAllCities/format/json/");
    const res = await httpRequest(url, {
      method: "POST",
      provider: this.providerName,
      body: this.credentialsPayload(),
    });

    const list = Array.isArray(res.data?.city_list)
      ? res.data.city_list
      : Array.isArray(res.data?.data)
        ? res.data.data
        : [];

    const cities = list.map((c) => ({
      id: c.id || c.city_id,
      name: c.name || c.city_name,
      code: String(c.id || c.city_id || ""),
    }));

    this._citiesCache = {
      data: cities,
      expiresAt: Date.now() + 24 * 60 * 60 * 1000,
    };
    sharedCityCache.set(cacheKey, this._citiesCache);
    return cities;
  }

  async resolveCityId(cityName) {
    const cities = await this.getCities();
    const needle = String(cityName).trim().toLowerCase();
    const match = cities.find(
      (c) => String(c.name || "").toLowerCase() === needle,
    );
    return match?.id || null;
  }

  async healthCheck() {
    try {
      await this.getCities();
      return { ok: true, message: "Leopard API reachable" };
    } catch (err) {
      return { ok: false, message: err.message };
    }
  }

  mapStatus(statusOrEvent) {
    if (statusOrEvent && typeof statusOrEvent === "object") {
      return mapLeopardStatus(statusOrEvent);
    }
    return mapLeopardStatus({ status: statusOrEvent });
  }
}

function firstArray(...candidates) {
  for (const candidate of candidates) {
    if (Array.isArray(candidate) && candidate.length) return candidate;
  }
  return [];
}

const TERMINAL_UNIFIED = new Set([
  UNIFIED_STATUSES.DELIVERED,
  UNIFIED_STATUSES.RETURNED,
  UNIFIED_STATUSES.CANCELLED,
  UNIFIED_STATUSES.FAILED,
]);

function preferTerminalStatus(packetStatus, scanStatus) {
  if (packetStatus && TERMINAL_UNIFIED.has(packetStatus)) return packetStatus;
  return scanStatus || packetStatus || UNIFIED_STATUSES.BOOKED;
}

function latestLeopardEvent(events) {
  if (!events.length) return null;
  let best = null;
  let bestTime = -Infinity;
  for (const event of events) {
    const time = event.eventTime ? new Date(event.eventTime).getTime() : NaN;
    if (!Number.isNaN(time) && time >= bestTime) {
      best = event;
      bestTime = time;
    }
  }
  // Leopard history is oldest-first when dates are missing.
  return best || events[events.length - 1];
}

function parseLooseDate(value) {
  if (!value) return null;
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value;
  const raw = String(value).trim();
  const wall = raw.match(
    /^(\d{4})-(\d{2})-(\d{2})[ T](\d{1,2}):(\d{2})(?::(\d{2}))?$/,
  );
  if (wall && !/(?:Z|[+-]\d{2}:?\d{2})$/i.test(raw)) {
    const [, year, month, day, hour, minute, second] = wall;
    // Leopard sends a Pakistan wall clock with no timezone.
    return new Date(Date.UTC(
      Number(year),
      Number(month) - 1,
      Number(day),
      Number(hour) - 5,
      Number(minute),
      Number(second || 0),
    ));
  }
  const parsed = new Date(raw);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

module.exports = LeopardCourier;
