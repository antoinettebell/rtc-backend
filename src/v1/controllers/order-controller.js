const {
  OrderService: Service,
  FoodTruckService,
  UserService,
  MenuItemService,
  CouponService,
  CouponUsageService,
  OrderCounterService,
  SettingService,
  PaymentsLogService,
  PlanService,
  EmployeeSessionService,
  ReviewTokenService,
} = require('../services');
const entityName = 'Order';
const mongoose = require('mongoose');
const https = require('https');
const http = require('http');
const CustomNotification = require('../../helper/custom-notification');
const SmsHelper = require('../../helper/sms-helper');
const {
  getRefundAmountExcludingTip,
  sendWalkUpRefundSms,
} = require('../../helper/walk-up-refund-sms-helper');
const {
  sendWalkUpTapToPayReceiptSms,
} = require('../../helper/walk-up-receipt-sms-helper');
const { buildPublicReviewUrl } = require('../../helper/review-url-helper');
const {
  getComboChildId,
  resolveRequestedComboSelections,
} = require('../../helper/combo-order-selection-helper');
const CyberSourcePaymentHelper = require('../../helper/cybersource-payment-helper');
const CyberSourceApplePayHelper = require('../../helper/cybersource-apple-pay-helper');
const CyberSourceGooglePayHelper = require('../../helper/cybersource-google-pay-helper');
const CyberSourceRefundHelper = require('../../helper/cybersource-refund-helper');
const {
  getApplePayCheckoutRequestShape,
  isApplePayCheckout,
} = require('../../helper/apple-pay-checkout-diagnostics');
const MailHelper = require('../../helper/mail-helper');
const TaxHelper = require('../../helper/tax-helper');
const {
  assertWalkUpPosPaymentMethodAllowed,
  assertVendorPlanCapability,
  normalizeVendorPlan,
} = require('../../helper/vendor-plan-helper');
const {
  getDiscountSourceItem,
} = require('../../helper/order-discount-helper');
const {
  calculateRuleBasedBogoPricing,
  roundCurrency,
} = require('../../helper/order-bogo-pricing-helper');
const VendorComplianceService = require('../services/vendor-compliance-service');
const {
  OrderModel,
  TapToPayPaymentAttemptModel,
  TapToPayTerminalModel,
  CustomerOrderSupportIssueModel,
} = require('../../models');
const {
  SUPPORT_PHONE_NUMBER,
  ROLLING_WINDOW_MS,
  getRefundDecision,
  buildSupportSmsBody,
  isWithinRefundRequestWindow,
} = require('../../helper/customer-order-support-helper');
const {
  isMenuTreeAvailableForTruck,
} = require('../../helper/menu-truck-unit-scope');
const {
  assertEmployeeCanUpdateOrder,
  employeeCanAccessOrder,
} = require('../../helper/employee-order-access');

const { env } = require('../../config');

const toMoney = (value, fallback = 0) => {
  const amount = Number(value);
  return Number.isFinite(amount) ? Math.max(0, amount) : fallback;
};

const toCents = (value) => Math.round(toMoney(value) * 100);
const centsToMoney = (value) => Number((Math.max(0, value) / 100).toFixed(2));

const DEFAULT_PLATFORM_SERVICE_FEE_RATE = 3.5;
const TAP_TO_PAY_RECONCILIATION_DELAY_MS = 15 * 1000;
const CUSTOMER_FEE_TIERS = [
  { min: 200, serviceFeeRate: 3.5, deliveryFee: 0.99 },
  { min: 80, serviceFeeRate: 3.5, deliveryFee: 3.99 },
  { min: 60, serviceFeeRate: 4.5, deliveryFee: 4.49 },
  { min: 40, serviceFeeRate: 4.5, deliveryFee: 5 },
  { min: 0, serviceFeeRate: 5.5, deliveryFee: 6.49 },
];

const DEFAULT_MAX_DELIVERY_DISTANCE_MILES = 7;
const DEFAULT_DELIVERY_CLOSE_TIME = '20:00';
const DELIVERY_CLOSE_BUFFER_MINUTES = 20;
const METERS_PER_MILE = 1609.344;
const DELIVERY_RADIUS_ERROR_CODE = 'DELIVERY_OUTSIDE_RADIUS';
const DELIVERY_OUTSIDE_RADIUS_MESSAGE =
  'Delivery is unavailable for this address because it is more than 7 miles from the vendor. Please choose pickup or enter another delivery address.';

const toNullableNumber = (value) => {
  const numberValue = Number(value);
  return Number.isFinite(numberValue) ? numberValue : null;
};

const getGoogleDistanceApiKey = () =>
  process.env.GOOGLE_DISTANCE_MATRIX_API_KEY ||
  process.env.GOOGLE_MAPS_API_KEY ||
  process.env.GOOGLE_PLACES_API_KEY ||
  process.env.MAPS_API_KEY ||
  null;

const getConfiguredDeliveryRadiusMiles = (foodTruck, settings) => {
  const vendorRadius = toNullableNumber(foodTruck?.deliveryRadiusMiles);
  const globalRadius =
    toNullableNumber(settings?.deliveryRadiusMiles) ??
    toNullableNumber(settings?.globalDeliveryRadiusMiles) ??
    toNullableNumber(process.env.MAX_DELIVERY_DISTANCE_MILES);

  return Math.min(
    vendorRadius ?? globalRadius ?? DEFAULT_MAX_DELIVERY_DISTANCE_MILES,
    DEFAULT_MAX_DELIVERY_DISTANCE_MILES
  );
};

const httpsGetJson = (url) =>
  new Promise((resolve, reject) => {
    https
      .get(url, (res) => {
        let responseData = '';
        res.on('data', (chunk) => {
          responseData += chunk;
        });
        res.on('end', () => {
          try {
            resolve(JSON.parse(responseData));
          } catch (error) {
            reject(error);
          }
        });
      })
      .on('error', reject);
  });

const parseTimeToMinutes = (time) => {
  const match = String(time || '').match(/^(\d{1,2}):(\d{2})/);
  if (!match) {
    return null;
  }

  const hours = Number(match[1]);
  const minutes = Number(match[2]);

  if (
    !Number.isInteger(hours) ||
    !Number.isInteger(minutes) ||
    hours < 0 ||
    hours > 23 ||
    minutes < 0 ||
    minutes > 59
  ) {
    return null;
  }

  return hours * 60 + minutes;
};

const getZonedDateParts = (date, timeZone) =>
  new Intl.DateTimeFormat('en-US', {
    timeZone,
    hour12: false,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  })
    .formatToParts(date)
    .reduce((acc, part) => {
      if (part.type !== 'literal') {
        acc[part.type] = part.value;
      }
      return acc;
    }, {});

const normalizeZonedHour = (hour) => {
  const parsed = Number(hour);
  return parsed === 24 ? 0 : parsed;
};

const getTimezoneForCoordinates = async ({ latitude, longitude }) => {
  const apiKey = getGoogleDistanceApiKey();

  if (!apiKey || latitude === null || longitude === null) {
    return 'America/New_York';
  }

  try {
    const timestamp = Math.floor(Date.now() / 1000);
    const url = `https://maps.googleapis.com/maps/api/timezone/json?location=${encodeURIComponent(
      `${latitude},${longitude}`
    )}&timestamp=${timestamp}&key=${encodeURIComponent(apiKey)}`;
    const result = await httpsGetJson(url);

    if (result?.status === 'OK' && result?.timeZoneId) {
      return result.timeZoneId;
    }

    console.warn('Vendor timezone lookup failed, using fallback timezone', {
      latitude,
      longitude,
      status: result?.status,
      errorMessage: result?.errorMessage,
    });
  } catch (error) {
    console.warn('Vendor timezone lookup failed, using fallback timezone', {
      latitude,
      longitude,
      message: error.message,
    });
  }

  return 'America/New_York';
};

const createDeliveryValidationError = (code, message, details = {}) => {
  const error = new Error(message);
  error.isDeliveryValidationError = true;
  error.deliveryCode = code;
  error.statusCode = details.statusCode || 409;
  Object.assign(error, details);
  return error;
};

const sendDeliveryValidationError = (res, error) =>
  res.status(error.statusCode || 409).json({
    success: false,
    eligible: false,
    code: error.deliveryCode || DELIVERY_RADIUS_ERROR_CODE,
    message: error.message,
    maximumMiles: error.maximumMiles,
    calculatedMiles: error.calculatedMiles,
    allowPickup: true,
  });

const getCustomerFeeTier = (foodSubtotal) => {
  const amount = toMoney(foodSubtotal);
  return CUSTOMER_FEE_TIERS.find((tier) => amount >= tier.min) || CUSTOMER_FEE_TIERS.at(-1);
};

const normalizeDeliveryFee = (fulfillmentType, deliveryFee, foodSubtotal = 0) => {
  if (fulfillmentType !== 'DELIVERY') {
    return 0;
  }

  const customerTierFee = getCustomerFeeTier(foodSubtotal).deliveryFee;
  if (deliveryFee !== undefined && deliveryFee !== null && deliveryFee !== '') {
    return customerTierFee;
  }

  return customerTierFee;
};

const normalizeDriverTip = (fulfillmentType, tip, tips) =>
  fulfillmentType === 'DELIVERY' ? toMoney(tip ?? tips) : 0;

const calculatePlatformServiceFee = ({
  subtotalAfterDiscount,
  foodTruckTip = 0,
  applyFee,
  includeTip = false,
  serviceFeeRate = DEFAULT_PLATFORM_SERVICE_FEE_RATE,
}) => {
  if (!applyFee) {
    return 0;
  }

  const baseCents =
    toCents(subtotalAfterDiscount) + (includeTip ? toCents(foodTruckTip) : 0);
  const feeCents = Math.round((baseCents * serviceFeeRate) / 100);

  return centsToMoney(feeCents);
};

const buildAvalaraAddress = async (addressData) => {
  const parsed = await TaxHelper.parseDynamicAddress(addressData);

  return {
    line1: parsed.lines || null,
    city: parsed.city,
    region: parsed.region,
    postalCode: parsed.postalCode,
    country: parsed.country,
    latitude: parsed.latitude || null,
    longitude: parsed.longitude || null,
  };
};

const getOrderAvalaraAddresses = async ({
  foodTruck,
  locationId,
  fulfillmentType,
  deliveryAddress,
  deliveryLat,
  deliveryLong,
}) => {
  const loc = (foodTruck.locations || []).find(
    (itm) => itm.zipcode && itm._id.toString() === locationId
  );

  if (!loc) {
    return { loc: null, shipFrom: null, shipTo: null };
  }

  const shipFrom = await buildAvalaraAddress(loc);
  const shipTo =
    fulfillmentType === 'DELIVERY' && deliveryAddress
      ? await buildAvalaraAddress({
          address: deliveryAddress,
          lat: deliveryLat,
          long: deliveryLong,
        })
      : shipFrom;

  return { loc, shipFrom, shipTo };
};

const calculateAvalaraOrderTax = async ({
  foodTruck,
  locationId,
  fulfillmentType,
  deliveryAddress,
  deliveryLat,
  deliveryLong,
  foodAmount,
  deliveryFee,
  serviceFee = 0,
  type = 'SalesOrder',
  commit = false,
  code,
  customerCode,
  purchaseOrderNo,
}) => {
  const { loc, shipFrom, shipTo } = await getOrderAvalaraAddresses({
    foodTruck,
    locationId,
    fulfillmentType,
    deliveryAddress,
    deliveryLat,
    deliveryLong,
  });

  if (!loc) {
    return { loc: null, result: null };
  }

  const result = await TaxHelper.calculateMarketplaceFoodDeliveryTax({
    shipFrom,
    shipTo,
    foodAmount,
    deliveryFee: fulfillmentType === 'DELIVERY' ? deliveryFee : 0,
    serviceFee,
    type,
    commit,
    code,
    customerCode,
    purchaseOrderNo,
  });

  return { loc, result };
};

const WALK_UP_ORDER_SOURCES = ['VENDOR_POS', 'WALK_UP_EMPLOYEE'];

const isVendorPosOrder = (user, orderSource) =>
  ['VENDOR', 'EMPLOYEE'].includes(user?.userType) &&
  WALK_UP_ORDER_SOURCES.includes(orderSource);

const normalizeWalkUpOrderSource = (user, orderSource) => {
  if (user?.userType === 'EMPLOYEE' && orderSource === 'VENDOR_POS') {
    return 'WALK_UP_EMPLOYEE';
  }

  return orderSource;
};

const isCashPaymentMethod = (paymentMethod) =>
  ['COD', 'CASH'].includes(paymentMethod);

const isGatewayPaymentMethod = (paymentMethod) =>
  !isCashPaymentMethod(paymentMethod);

const sanitizePaymentLogPayload = (payload) => {
  if (!payload || typeof payload !== 'object') {
    return payload;
  }
  const sanitized = { ...payload };
  [
    'opaqueToken',
    'opaqueData',
    'paymentData',
    'payment_data',
    'dataValue',
    'rawToken',
    'token',
    'fullResponse',
  ].forEach((field) => {
    if (sanitized[field] !== undefined) {
      sanitized[field] = '[REDACTED]';
    }
  });
  return sanitized;
};

const getFoodTruckPlan = async (foodTruck) =>
  foodTruck?.planId ? PlanService.getById(foodTruck.planId) : null;

const getFoodTruckVendorTierRate = async (foodTruck) => {
  const plan = await getFoodTruckPlan(foodTruck);
  return Number(normalizeVendorPlan(plan)?.rate || 0);
};

const assertVendorPosAccess = async (foodTruck, paymentMethod, actorType) => {
  const plan = await getFoodTruckPlan(foodTruck);
  assertWalkUpPosPaymentMethodAllowed(plan, paymentMethod, actorType);

  if (paymentMethod === 'TAP_TO_PAY') {
    assertVendorPlanCapability(
      plan,
      'tapToPay',
      'Tap to Pay is not available for your current vendor plan.'
    );
  }

  return normalizeVendorPlan(plan);
};

const buildWalkUpAuditFields = ({
  user,
  foodTruck,
  locationId,
  truckUnitId = null,
  orderSource,
  paymentMethod,
  plan,
}) => {
  if (!WALK_UP_ORDER_SOURCES.includes(orderSource)) {
    return {};
  }

  const vendorUserId =
    user.userType === 'EMPLOYEE' ? user.vendor_user_id : user._id;
  const foodTruckId = foodTruck?._id;
  const truckUnit = resolveOrderTruckUnit({
    foodTruck,
    locationId,
    truckUnitId,
    user,
  });
  const employeeName =
    user.userType === 'EMPLOYEE'
      ? [user.first_name, user.last_name].filter(Boolean).join(' ')
      : null;

  return {
    created_by_type: user.userType === 'EMPLOYEE' ? 'EMPLOYEE' : 'VENDOR',
    employee_internal_id:
      user.userType === 'EMPLOYEE' ? user.employee_internal_id : null,
    employee_session_id:
      user.userType === 'EMPLOYEE' ? user.employee_session_id : null,
    employee_login_id:
      user.userType === 'EMPLOYEE' ? user.employee_login_id : null,
    employee_name: employeeName || null,
    vendor_user_id: vendorUserId,
    food_truck_id: foodTruckId,
    location_id: locationId,
    truck_unit_id: truckUnit?._id || null,
    truck_unit_name: truckUnit?.name || null,
    truck_unit_phone: truckUnit?.phone || null,
    order_source: orderSource,
    payment_method: paymentMethod,
    vendor_tier_at_transaction: plan
      ? {
          slug: plan.slug,
          name: plan.name,
          rate: plan.rate,
          payoutTimingLabel: plan.payoutTimingLabel,
          capabilities: plan.capabilities,
        }
      : null,
    created_at: new Date(),
  };
};

const resolveOrderTruckUnit = ({ foodTruck, locationId, truckUnitId = null, user }) => {
  const units = foodTruck?.truck_units || [];
  const requestedTruckUnitId =
    user?.userType === 'EMPLOYEE'
      ? user.assigned_truck_unit_id
      : truckUnitId;
  if (user?.userType === 'EMPLOYEE' || requestedTruckUnitId) {
    return units.find(
      (unit) =>
        unit._id?.toString() === requestedTruckUnitId?.toString() &&
        !unit.is_archived
    ) || null;
  }
  return (
    units.find(
      (unit) =>
        !unit.is_archived &&
        (unit.open_locations || []).some(
          (location) =>
            location.locationId?.toString() === locationId?.toString() &&
            location.isOrderingOpen
        )
    ) ||
    units.find((unit) => unit.is_primary && !unit.is_archived) ||
    null
  );
};

const getFoodTruckLocationById = (foodTruck, locationId) =>
  (foodTruck?.locations || []).find(
    (location) => location?._id?.toString() === locationId?.toString()
  ) || null;

const getLocationCoordinates = (location) => ({
  latitude: toNullableNumber(location?.lat ?? location?.latitude),
  longitude: toNullableNumber(location?.long ?? location?.longitude),
});

const buildVendorPhone = (foodTruck, vendorUser, truckUnit) => {
  const phone =
    truckUnit?.phone ||
    foodTruck?.phone ||
    foodTruck?.phoneNumber ||
    foodTruck?.businessPhone ||
    vendorUser?.mobileNumber ||
    null;

  if (!phone) {
    return null;
  }

  if (truckUnit?.phone || phone?.startsWith?.('+')) {
    return phone;
  }

  return `${vendorUser?.countryCode || ''}${phone}`;
};

const resolveVendorPickupDetails = ({
  foodTruck,
  locationId,
  truckUnitId = null,
  user = {},
  vendorUser = null,
}) => {
  const location = getFoodTruckLocationById(foodTruck, locationId);
  const truckUnit = resolveOrderTruckUnit({
    foodTruck,
    locationId,
    truckUnitId,
    user,
  });
  const { latitude, longitude } = getLocationCoordinates(location);

  return {
    location,
    truckUnit,
    source: location ? 'foodTruck.locations' : 'missing',
    name: truckUnit?.name || foodTruck?.name || foodTruck?.businessName || null,
    address: location?.address || null,
    phone: buildVendorPhone(foodTruck, vendorUser, truckUnit),
    latitude,
    longitude,
  };
};

const getBusinessHoursForLocation = (foodTruck, locationId) =>
  (foodTruck?.businessHours || []).find(
    (hours) => hours?.locationId?.toString() === locationId?.toString()
  ) || null;

const hasUsableBusinessHours = (businessHours) => {
  if (!businessHours || businessHours.available === false) {
    return !!businessHours;
  }

  const startMinutes = parseTimeToMinutes(businessHours.startTime);
  const endMinutes = parseTimeToMinutes(businessHours.endTime);

  return (
    startMinutes !== null &&
    endMinutes !== null &&
    startMinutes !== endMinutes
  );
};

const validateDeliveryBusinessHours = async ({
  foodTruck,
  locationId,
  pickup,
  orderId = null,
}) => {
  const businessHours = getBusinessHoursForLocation(foodTruck, locationId);
  const hasConfiguredBusinessHours = hasUsableBusinessHours(businessHours);

  if (businessHours && businessHours.available === false) {
    throw createDeliveryValidationError(
      'DELIVERY_BUSINESS_HOURS_CLOSED',
      'Delivery is unavailable because this vendor is closed for delivery orders. Please choose pickup or try another vendor.'
    );
  }

  const closeTime =
    hasConfiguredBusinessHours && businessHours.endTime
      ? businessHours.endTime
      : DEFAULT_DELIVERY_CLOSE_TIME;
  const closeMinutes = parseTimeToMinutes(closeTime);

  if (closeMinutes === null) {
    console.warn('Delivery business hours close time is invalid', {
      orderId,
      vendorId: foodTruck?._id?.toString(),
      locationId,
      closeTime,
    });
    throw createDeliveryValidationError(
      'DELIVERY_BUSINESS_HOURS_INVALID',
      'Delivery hours could not be validated for this vendor. Please choose pickup or try another vendor.'
    );
  }

  const timeZone = await getTimezoneForCoordinates({
    latitude: pickup.latitude,
    longitude: pickup.longitude,
  });
  const nowParts = getZonedDateParts(new Date(), timeZone);
  const currentMinutes =
    normalizeZonedHour(nowParts.hour) * 60 + Number(nowParts.minute);
  const cutoffMinutes = closeMinutes - DELIVERY_CLOSE_BUFFER_MINUTES;
  const isPastCutoff = currentMinutes >= cutoffMinutes;

  console.log('Delivery business hours validation', {
    orderId,
    vendorId: foodTruck?._id?.toString(),
    locationId,
    pickupAddress: pickup.address,
    timeZone,
    configuredBusinessHours: hasConfiguredBusinessHours,
    closeTime,
    closeBufferMinutes: DELIVERY_CLOSE_BUFFER_MINUTES,
    currentLocalTime: `${nowParts.hour}:${nowParts.minute}`,
    cutoffMinutes,
    eligible: !isPastCutoff,
  });

  if (isPastCutoff) {
    throw createDeliveryValidationError(
      'DELIVERY_TOO_CLOSE_TO_CLOSING',
      'Delivery is unavailable within 20 minutes of the vendor closing. Please choose pickup or try another vendor.'
    );
  }

  return {
    timeZone,
    closeTime,
    closeBufferMinutes: DELIVERY_CLOSE_BUFFER_MINUTES,
    configuredBusinessHours: hasConfiguredBusinessHours,
  };
};

const geocodeAddress = async ({ address, apiKey }) => {
  if (!address) {
    return null;
  }

  const url = `https://maps.googleapis.com/maps/api/geocode/json?address=${encodeURIComponent(
    address
  )}&key=${encodeURIComponent(apiKey)}`;
  const result = await httpsGetJson(url);
  const location = result?.results?.[0]?.geometry?.location;

  if (result?.status !== 'OK' || !location) {
    return null;
  }

  return {
    latitude: toNullableNumber(location.lat),
    longitude: toNullableNumber(location.lng),
  };
};

const getDrivingDistanceMiles = async ({
  origin,
  destination,
  originAddress,
  destinationAddress,
}) => {
  const apiKey = getGoogleDistanceApiKey();

  if (!apiKey) {
    throw createDeliveryValidationError(
      'DELIVERY_DISTANCE_UNAVAILABLE',
      'Delivery distance validation is unavailable. Please choose pickup or try again later.',
      { statusCode: 503 }
    );
  }

  let resolvedOrigin = origin;
  let resolvedDestination = destination;

  if (
    resolvedOrigin.latitude === null ||
    resolvedOrigin.longitude === null
  ) {
    resolvedOrigin = await geocodeAddress({ address: originAddress, apiKey });
  }

  if (
    resolvedDestination.latitude === null ||
    resolvedDestination.longitude === null
  ) {
    resolvedDestination = await geocodeAddress({
      address: destinationAddress,
      apiKey,
    });
  }

  if (
    !resolvedOrigin ||
    resolvedOrigin.latitude === null ||
    resolvedOrigin.longitude === null ||
    !resolvedDestination ||
    resolvedDestination.latitude === null ||
    resolvedDestination.longitude === null
  ) {
    throw createDeliveryValidationError(
      'DELIVERY_ADDRESS_INVALID',
      'Delivery distance could not be validated for this address. Please choose pickup or enter another delivery address.'
    );
  }

  const originParam = `${resolvedOrigin.latitude},${resolvedOrigin.longitude}`;
  const destinationParam = `${resolvedDestination.latitude},${resolvedDestination.longitude}`;
  const url = `https://maps.googleapis.com/maps/api/distancematrix/json?units=imperial&origins=${encodeURIComponent(
    originParam
  )}&destinations=${encodeURIComponent(destinationParam)}&key=${encodeURIComponent(
    apiKey
  )}`;
  const result = await httpsGetJson(url);
  const element = result?.rows?.[0]?.elements?.[0];

  if (result?.status !== 'OK' || element?.status !== 'OK') {
    throw createDeliveryValidationError(
      'DELIVERY_ADDRESS_INVALID',
      'Delivery distance could not be validated for this address. Please choose pickup or enter another delivery address.'
    );
  }

  return {
    miles: Number((Number(element.distance.value) / METERS_PER_MILE).toFixed(2)),
    origin: resolvedOrigin,
    destination: resolvedDestination,
  };
};

const validateDeliveryEligibility = async ({
  foodTruck,
  settings,
  locationId,
  truckUnitId = null,
  user = {},
  deliveryAddress,
  deliveryLat,
  deliveryLong,
  orderId = null,
  shipdayRequestSent = false,
}) => {
  const vendorUserId = foodTruck?.userId?._id || foodTruck?.userId;
  const vendorUser = vendorUserId
    ? await UserService.getById(vendorUserId)
    : null;
  const pickup = resolveVendorPickupDetails({
    foodTruck,
    locationId,
    truckUnitId,
    user,
    vendorUser,
  });

  if (
    !pickup.address ||
    pickup.latitude === null ||
    pickup.longitude === null
  ) {
    console.error('Delivery pickup validation failed', {
      orderId,
      vendorId: foodTruck?._id?.toString(),
      locationId,
      pickupAddressSource: pickup.source,
      hasAddress: !!pickup.address,
      hasLatitude: pickup.latitude !== null,
      hasLongitude: pickup.longitude !== null,
      shipdayRequestSent,
    });
    throw createDeliveryValidationError(
      'DELIVERY_VENDOR_PICKUP_INVALID',
      'Delivery is unavailable because the vendor does not have a valid pickup address. Please choose pickup or try another vendor.'
    );
  }

  if (!deliveryAddress) {
    throw createDeliveryValidationError(
      'DELIVERY_ADDRESS_INVALID',
      'Delivery address is required. Please choose pickup or enter a delivery address.'
    );
  }

  const businessHoursValidation = await validateDeliveryBusinessHours({
    foodTruck,
    locationId,
    pickup,
    orderId,
  });

  const maximumMiles = getConfiguredDeliveryRadiusMiles(foodTruck, settings);
  const distance = await getDrivingDistanceMiles({
    origin: {
      latitude: pickup.latitude,
      longitude: pickup.longitude,
    },
    destination: {
      latitude: toNullableNumber(deliveryLat),
      longitude: toNullableNumber(deliveryLong),
    },
    originAddress: pickup.address,
    destinationAddress: deliveryAddress,
  });
  const eligible = distance.miles <= maximumMiles;
  const logPayload = {
    orderId,
    vendorId: foodTruck?._id?.toString(),
    vendorFulfillmentAddress: pickup.address,
    customerDeliveryAddress: deliveryAddress,
    vendorTimeZone: businessHoursValidation.timeZone,
    vendorCloseTime: businessHoursValidation.closeTime,
    closeBufferMinutes: businessHoursValidation.closeBufferMinutes,
    calculatedDrivingMiles: distance.miles,
    maximumAllowedMiles: maximumMiles,
    eligibilityResult: eligible,
    shipdayRequestSent,
  };

  console.log('Delivery eligibility validation', logPayload);

  if (!eligible) {
    throw createDeliveryValidationError(
      DELIVERY_RADIUS_ERROR_CODE,
      DELIVERY_OUTSIDE_RADIUS_MESSAGE,
      {
        maximumMiles,
        calculatedMiles: distance.miles,
      }
    );
  }

  return {
    eligible: true,
    maximumMiles,
    calculatedMiles: distance.miles,
    pickup,
    customerCoordinates: distance.destination,
    businessHours: businessHoursValidation,
  };
};

const touchEmployeeSession = async (user) => {
  if (user?.userType !== 'EMPLOYEE') {
    return;
  }

  await EmployeeSessionService.touchSession(
    user.employee_session_id,
    user.employee_internal_id
  );
};

const assertActiveEmployeeSession = async (user) => {
  if (user?.userType !== 'EMPLOYEE') {
    return null;
  }

  return EmployeeSessionService.assertActiveEmployeeSession(
    user.employee_session_id,
    user.employee_internal_id
  );
};

const assertPosActorFoodTruckAccess = (user, foodTruck, locationId = null) => {
  if (user?.userType === 'VENDOR') {
    return foodTruck.userId?.toString() === user._id?.toString();
  }

  if (user?.userType === 'EMPLOYEE') {
    const hasTruckAccess =
      foodTruck._id?.toString() === user.food_truck_id?.toString() &&
      foodTruck.userId?.toString() === user.vendor_user_id?.toString();
    const hasLocationAccess =
      !locationId ||
      locationId?.toString() === user.assigned_location_id?.toString();

    return hasTruckAccess && hasLocationAccess;
  }

  return false;
};

const assertVendorTapToPayAccess = async (user) => {
  if (!['VENDOR', 'EMPLOYEE'].includes(user?.userType)) {
    return;
  }

  const foodTruck =
    user.userType === 'EMPLOYEE'
      ? await FoodTruckService.getByData(
          { _id: user.food_truck_id, userId: user.vendor_user_id },
          { singleResult: true }
        )
      : await FoodTruckService.getByData(
          { userId: user._id },
          { singleResult: true }
        );
  const plan = await getFoodTruckPlan(foodTruck);
  assertVendorPlanCapability(
    plan,
    'tapToPay',
    'Tap to Pay is not available for your current vendor plan.'
  );

  const compliance = await VendorComplianceService.calculateComplianceSummary(foodTruck);
  if (!compliance.eligible || Number(compliance.score) !== 100) {
    const error = new Error(
      'Tap to Pay requires a 100% compliant vendor profile. Please complete all compliance requirements.'
    );
    error.code = 403;
    error.compliance = compliance;
    throw error;
  }
};

const getTapToPayAttemptActorFilter = (user) =>
  user?.userType === 'EMPLOYEE'
    ? {
        actor_type: 'EMPLOYEE',
        employee_internal_id: user.employee_internal_id,
        vendor_user_id: user.vendor_user_id,
      }
    : {
        actor_type: 'VENDOR',
        vendor_user_id: user?._id,
      };

exports.prepareTapToPayAttempt = async (req, res, next) => {
  try {
    const { foodTruckId, amount, currency = 'USD', checkoutKey } = req.body;
    const { user } = req;
    await assertVendorTapToPayAccess(user);
    await assertActiveEmployeeSession(user);

    const foodTruck = await FoodTruckService.getById(foodTruckId);
    if (!foodTruck || !assertPosActorFoodTruckAccess(user, foodTruck)) {
      return res.error(new Error('Food truck not found or access denied'), 404);
    }

    const actorFilter = getTapToPayAttemptActorFilter(user);
    let attempt = await TapToPayPaymentAttemptModel.findOneAndUpdate(
      {
        food_truck_id: foodTruck._id,
        checkout_key: checkoutKey,
        ...actorFilter,
        status: 'PREPARED',
      },
      {
        $set: {
          amount: roundCurrency(amount),
          currency,
        },
      },
      { new: true }
    );

    if (!attempt) {
      const counter = await OrderCounterService.updateTheCounter(foodTruck._id);
      try {
        attempt = await TapToPayPaymentAttemptModel.create({
          food_truck_id: foodTruck._id,
          vendor_user_id:
            user.userType === 'EMPLOYEE' ? user.vendor_user_id : user._id,
          employee_internal_id:
            user.userType === 'EMPLOYEE' ? user.employee_internal_id : null,
          actor_type: user.userType,
          checkout_key: checkoutKey,
          order_number: counter.sequenceValue,
          amount: roundCurrency(amount),
          currency,
        });
      } catch (error) {
        if (error?.code !== 11000) throw error;
        attempt = await TapToPayPaymentAttemptModel.findOneAndUpdate(
          {
            food_truck_id: foodTruck._id,
            checkout_key: checkoutKey,
            ...actorFilter,
            status: 'PREPARED',
          },
          { $set: { amount: roundCurrency(amount), currency } },
          { new: true }
        );
        if (!attempt) throw error;
      }
    }

    return res.data(
      {
        attempt: {
          id: attempt._id,
          orderNumber: attempt.order_number,
          reference: attempt.reference,
          amount: attempt.amount,
          status: attempt.status,
        },
      },
      'Tap to Pay attempt prepared'
    );
  } catch (error) {
    return next(error);
  }
};

exports.startTapToPayAttempt = async (req, res, next) => {
  try {
    const now = new Date();
    const attempt = await TapToPayPaymentAttemptModel.findOneAndUpdate(
      {
        _id: req.params.id,
        ...getTapToPayAttemptActorFilter(req.user),
        status: 'PREPARED',
      },
      {
        $set: {
          status: 'PROCESSING',
          started_at: now,
          next_reconciliation_at: new Date(
            now.getTime() + TAP_TO_PAY_RECONCILIATION_DELAY_MS
          ),
        },
      },
      { new: true }
    );
    if (!attempt) {
      return res.error(new Error('Tap to Pay attempt is unavailable'), 409);
    }
    return res.data({ started: true }, 'Tap to Pay attempt started');
  } catch (error) {
    return next(error);
  }
};

exports.cancelTapToPayAttempt = async (req, res, next) => {
  try {
    const now = new Date();
    const attempt = await TapToPayPaymentAttemptModel.findOneAndUpdate(
      {
        _id: req.params.id,
        ...getTapToPayAttemptActorFilter(req.user),
        status: { $in: ['PREPARED', 'PROCESSING'] },
      },
      {
        $set: {
          status: 'CANCELED',
          canceled_at: now,
          next_reconciliation_at: null,
        },
      },
      { new: true }
    );
    if (!attempt) {
      return res.error(new Error('Tap to Pay attempt is unavailable'), 409);
    }
    return res.data({ canceled: true }, 'Tap to Pay attempt canceled');
  } catch (error) {
    return next(error);
  }
};

const normalizeOpaquePaymentData = (paymentData) => {
  if (!paymentData || typeof paymentData !== 'object') {
    return {
      opaqueToken: paymentData,
      dataDescriptor: null,
    };
  }

  const tokenSource =
    paymentData.opaqueToken && typeof paymentData.opaqueToken === 'object'
      ? paymentData.opaqueToken
      : paymentData.opaqueData && typeof paymentData.opaqueData === 'object'
      ? paymentData.opaqueData
      : paymentData;

  return {
    opaqueToken:
      tokenSource.dataValue ||
      tokenSource.token ||
      tokenSource.opaqueToken ||
      paymentData.dataValue ||
      paymentData.token ||
      null,
    dataDescriptor:
      tokenSource.dataDescriptor || paymentData.dataDescriptor || null,
  };
};

const isLocationOpenForNormalOrdering = (foodTruck, locationId) => {
  if (!locationId) return false;

  const loc = (foodTruck.locations || []).find(
    (item) => item._id?.toString() === locationId
  );
  if (!loc) return false;

  return foodTruck.currentLocation?.toString() === locationId;
};

const buildInitialStatusTime = (orderStatus) => {
  const now = new Date().toISOString();
  return {
    placedAt: now,
    canceledAt: null,
    acceptedAt:
      orderStatus === 'ACCEPTED' || orderStatus === 'PREPARING' ? now : null,
    rejectedAt: null,
    preparingAt: orderStatus === 'PREPARING' ? now : null,
    readyAt: null,
    driverPickedUpAt: null,
    deliveredAt: null,
    completedAt: null,
  };
};

const getFoodTruckDisplayName = (foodTruck) =>
  foodTruck?.truckName ||
  foodTruck?.name ||
  foodTruck?.businessName ||
  foodTruck?.companyName ||
  'the food truck';

const buildWalkUpReviewUrl = ({ order, reviewToken }) => {
  return buildPublicReviewUrl(reviewToken);
};

const sendWalkUpGuestSms = async ({ order, status, foodTruck }) => {
  const phone = order?.guestCustomer?.phone;
  if (!phone || !WALK_UP_ORDER_SOURCES.includes(order?.orderSource)) {
    return { skipped: true, reason: 'not_walkup_guest_sms' };
  }

  const orderLabel = order.orderNumber ? `#${order.orderNumber}` : '';
  const truckName = getFoodTruckDisplayName(foodTruck);
  let body = null;

  if (status === 'READY_FOR_PICKUP') {
    body = `RTC: Your order ${orderLabel} from ${truckName} is ready for pickup.`;
  }

  if (status === 'COMPLETED') {
    const tokenClaim = await ReviewTokenService.createForWalkUpOrder(order);
    if (!tokenClaim) {
      return { skipped: true, reason: 'review_request_already_created' };
    }
    const reviewUrl = buildWalkUpReviewUrl({
      order,
      reviewToken: tokenClaim.rawToken,
    });
    if (!reviewUrl) {
      await ReviewTokenService.markFailed(
        tokenClaim.reviewRequest._id,
        'PUBLIC_REVIEW_URL is invalid or missing'
      );
      return { skipped: true, reason: 'invalid_public_review_url' };
    }
    body = `Round Da' Corner: Your order from ${truckName} is complete.\n\nRate your experience:\n${reviewUrl}\n\nReply STOP to opt out.`;

    const result = await SmsHelper.sendSms({
      to: phone,
      body,
      metadata: {
        orderId: order._id?.toString(),
        orderNumber: order.orderNumber,
        orderStatus: status,
        orderSource: order.orderSource,
        foodTruckId: order.foodTruckId?.toString(),
        reviewUrlHost: new URL(reviewUrl).host,
        tokenSuffix: tokenClaim.rawToken.slice(-4),
      },
    });
    if (result?.failed || result?.skipped) {
      await ReviewTokenService.markFailed(
        tokenClaim.reviewRequest._id,
        result?.reason || 'SMS was not sent'
      );
    } else {
      await ReviewTokenService.markSent(tokenClaim.reviewRequest._id);
    }
    return result;
  }

  if (!body) {
    return { skipped: true, reason: 'unsupported_walkup_sms_status' };
  }

  return SmsHelper.sendSms({
    to: phone,
    body,
    metadata: {
      orderId: order._id?.toString(),
      orderNumber: order.orderNumber,
      orderStatus: status,
      orderSource: order.orderSource,
      foodTruckId: order.foodTruckId?.toString(),
    },
  });
};

const shouldCreateShipdayDelivery = (order) =>
  order?.fulfillmentType === 'DELIVERY' || order?.orderType === 'DELIVERY';

const getCustomerAddress = (user) => {
  const parts = [
    user?.addressLine1,
    user?.addressLine2,
    user?.addressCity,
    user?.addressState,
    user?.addressPostal,
    user?.addressCountry,
  ].filter((part) => part && part !== 'NA');

  return parts.join(', ');
};

const postJson = async (url, payload) => {
  const body = JSON.stringify(payload);
  const parsedUrl = new URL(url);

  return new Promise((resolve, reject) => {
    const transport = parsedUrl.protocol === 'http:' ? http : https;
    const req = transport.request(
      {
        hostname: parsedUrl.hostname,
        path: `${parsedUrl.pathname}${parsedUrl.search}`,
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(body),
        },
      },
      (res) => {
        let responseData = '';

        res.on('data', (chunk) => {
          responseData += chunk;
        });
        res.on('end', () => {
          const responseBody = (() => {
            try {
              return JSON.parse(responseData);
            } catch (e) {
              return responseData;
            }
          })();

          if (res.statusCode >= 200 && res.statusCode < 300) {
            resolve(responseBody);
            return;
          }

          const error = new Error('Shipday delivery creation failed');
          error.statusCode = res.statusCode;
          error.responseBody = responseBody;
          reject(error);
        });
      }
    );

    req.on('error', reject);
    req.write(body);
    req.end();
  });
};

const createShipdayDeliveryForAcceptedOrder = async (order, foodTruck) => {
  if (!shouldCreateShipdayDelivery(order) || order.shipdayOrderCreatedAt) {
    return null;
  }

  const shipdayDeliveryFunctionUrl =
    process.env.SHIPDAY_DELIVERY_FUNCTION_URL ||
    process.env.AZURE_SHIPDAY_FUNCTION_URL;

  if (!shipdayDeliveryFunctionUrl) {
    throw new Error(
      'Missing SHIPDAY_DELIVERY_FUNCTION_URL or AZURE_SHIPDAY_FUNCTION_URL'
    );
  }

  const customer = await UserService.getById(order.userId);
  const customerAddress = order.deliveryAddress || getCustomerAddress(customer);
  const settings = await SettingService.getByData({}, { singleResult: true });

  if (!customerAddress) {
    throw new Error('Customer delivery address is required for Shipday');
  }

  let deliveryValidation = null;
  try {
    deliveryValidation = await validateDeliveryEligibility({
      foodTruck,
      settings,
      locationId: order.locationId,
      truckUnitId: order.truck_unit_id,
      user: {},
      deliveryAddress: customerAddress,
      deliveryLat: order.deliveryLat,
      deliveryLong: order.deliveryLong,
      orderId: order._id?.toString(),
      shipdayRequestSent: false,
    });
  } catch (error) {
    if (error.isDeliveryValidationError) {
      console.error('Shipday delivery blocked by RTC validation', {
        orderId: order._id?.toString(),
        orderNumber: order.orderNumber,
        vendorId: foodTruck?._id?.toString(),
        code: error.deliveryCode,
        message: error.message,
        calculatedMiles: error.calculatedMiles,
        maximumMiles: error.maximumMiles,
        shipdayRequestSent: false,
      });
    }
    throw error;
  }

  const pickup = deliveryValidation.pickup;

  if (!pickup.phone) {
    throw new Error('Vendor pickup phone is required for Shipday');
  }

  console.log('Shipday delivery pickup payload', {
    orderId: order._id?.toString(),
    orderNumber: order.orderNumber,
    vendorId: foodTruck?._id?.toString(),
    pickupAddressSource: pickup.source,
    restaurantName: pickup.name,
    restaurantAddress: pickup.address,
    restaurantPhoneNumber: pickup.phone,
    pickupLatitude: pickup.latitude,
    pickupLongitude: pickup.longitude,
    shipdayRequestSent: true,
  });

  return postJson(shipdayDeliveryFunctionUrl, {
    fulfillmentType: 'DELIVERY',
    orderId: order.orderNumber || order._id.toString(),
    vendorId: foodTruck?._id?.toString(),
    customerName: [customer?.firstName, customer?.lastName]
      .filter(Boolean)
      .join(' '),
    customerPhone: `${customer?.countryCode || ''}${
      customer?.mobileNumber || ''
    }`,
    customerAddress,
    vendorName: pickup.name,
    vendorAddress: pickup.address,
    vendorPhone: pickup.phone,
    pickupLatitude: pickup.latitude,
    pickupLongitude: pickup.longitude,
    pickupAddressSource: pickup.source,
    deliveryDistanceMiles: deliveryValidation.calculatedMiles,
    deliveryRadiusMiles: deliveryValidation.maximumMiles,
    totalOrderCost: order.totalOrderCost || order.total,
    total: order.total,
    deliveryFee: normalizeDeliveryFee(order.fulfillmentType, order.deliveryFee),
    tips: order.tips || order.tip || 0,
    tip: order.tip || order.tips || 0,
    tax: order.tax || order.taxAmount || 0,
  });
};

const claimShipdayDeliveryCreation = async (order) => {
  if (!shouldCreateShipdayDelivery(order) || order.shipdayOrderCreatedAt) {
    return false;
  }

  const result = await OrderModel.updateOne(
    {
      _id: order._id,
      shipdayOrderCreatedAt: null,
      shipdayCreationStatus: { $ne: 'PENDING' },
    },
    {
      $set: {
        shipdayCreationStartedAt: new Date(),
        shipdayCreationStatus: 'PENDING',
      },
    }
  );

  return result.modifiedCount === 1;
};

const getShipdayDeliveryOrderId = (order) => {
  const response = order?.shipdayResponse || {};
  return (
    response.orderId ||
    response.order_id ||
    response.id ||
    response.orderNumber ||
    response.order_number ||
    response.order?.orderId ||
    response.order?.orderNumber ||
    response.data?.orderId ||
    response.data?.orderNumber ||
    null
  );
};

const updateShipdayReadyForPickup = async (order) => {
  if (!shouldCreateShipdayDelivery(order)) {
    return null;
  }

  const shipdayOrderId = getShipdayDeliveryOrderId(order);
  if (!shipdayOrderId) {
    throw new Error('Missing Shipday order id for ready for pickup update');
  }

  const shipdayStatusFunctionUrl =
    process.env.SHIPDAY_DELIVERY_STATUS_FUNCTION_URL ||
    process.env.AZURE_SHIPDAY_STATUS_FUNCTION_URL;

  if (!shipdayStatusFunctionUrl) {
    throw new Error(
      'Missing SHIPDAY_DELIVERY_STATUS_FUNCTION_URL or AZURE_SHIPDAY_STATUS_FUNCTION_URL'
    );
  }

  return postJson(shipdayStatusFunctionUrl, {
    action: 'READY_FOR_PICKUP',
    orderId: order.orderNumber || order._id.toString(),
    shipdayOrderId,
    readyToPickup: true,
  });
};

const normalizeShipdayStatus = (status) =>
  String(status || '')
    .trim()
    .toUpperCase()
    .replace(/[\s-]+/g, '_');

const SHIPDAY_STATUS_MAP = {
  ACCEPTED: 'ACCEPTED',
  PICKED_UP: 'DRIVER_PICKED_UP',
  READY_TO_DELIVER: 'DRIVER_PICKED_UP',
  DELIVERED: 'DELIVERED',
  ALREADY_DELIVERED: 'DELIVERED',
};

const getShipdayOrderFilter = (orderId) => {
  const filters = [{ orderNumber: Number(orderId) }];

  if (mongoose.Types.ObjectId.isValid(orderId)) {
    filters.push({ _id: new mongoose.Types.ObjectId(orderId) });
  }

  return {
    deletedAt: null,
    $or: filters.filter((filter) => {
      if ('orderNumber' in filter) {
        return Number.isFinite(filter.orderNumber);
      }
      return true;
    }),
  };
};

const normalizeMenuOptions = (menuItem, type) => {
  const optionsKey = `${type}Options`;
  const legacyKey = type === 'flavor' ? 'flavors' : 'toppings';
  const rawOptions =
    Array.isArray(menuItem?.[optionsKey]) && menuItem[optionsKey].length > 0
      ? menuItem[optionsKey]
      : menuItem?.[legacyKey];

  if (!Array.isArray(rawOptions)) {
    return [];
  }

  const normalizedOptions = rawOptions
    .map((option) => {
      if (typeof option === 'string') {
        return {
          name: option,
          hasCost: false,
          cost: 0,
        };
      }

      const cost =
        Number(
          option?.cost ??
            option?.price ??
            option?.additionalCost ??
            option?.extraCost ??
            option?.optionCost ??
            0
        ) || 0;

      return {
        name: option?.name || option?.label,
        hasCost:
          (option?.name || option?.label || '').trim().toLowerCase() !==
            'plain' &&
          cost > 0 &&
          option?.hasCost !== false,
        cost:
          (option?.name || option?.label || '').trim().toLowerCase() === 'plain'
            ? 0
            : cost,
      };
    })
    .filter((option) => option.name);

  if (
    ['flavor', 'topping'].includes(type) &&
    !normalizedOptions.some(
      (option) => option.name.trim().toLowerCase() === 'plain'
    )
  ) {
    return [{ name: 'Plain', hasCost: false, cost: 0 }, ...normalizedOptions];
  }

  return normalizedOptions.map((option) =>
    option.name.trim().toLowerCase() === 'plain'
      ? { ...option, name: 'Plain', hasCost: false, cost: 0 }
      : option
  );
};

const validateSelectionsAndGetCost = ({
  menuItem,
  selectedOptions,
  type,
  requiredCount,
  itemName,
}) => {
  const label = type === 'flavor' ? 'flavor' : 'topping';
  const options = normalizeMenuOptions(menuItem, type);
  const selected = Array.isArray(selectedOptions) ? selectedOptions : [];
  const maxCount = Math.min(
    Math.max(0, Number(requiredCount) || options.length),
    options.length
  );

  if (selected.length < 1 || selected.length > maxCount) {
    throw new Error(
      `Please select at least 1 and no more than ${maxCount} ${label}${
        maxCount === 1 ? '' : 's'
      } for the "${itemName}"`
    );
  }

  const invalidOption = selected.find((selectedOption) => {
    const optionName =
      typeof selectedOption === 'string'
        ? selectedOption
        : selectedOption?.name || selectedOption?.label || '';
    return !options.some((option) => option.name === optionName);
  });

  if (invalidOption) {
    const invalidName =
      typeof invalidOption === 'string'
        ? invalidOption
        : invalidOption?.name || invalidOption?.label || '';
    throw new Error(
      `Invalid ${label} "${invalidName}" selected for the "${itemName}"`
    );
  }

  return selected.reduce((sum, selectedOption) => {
    const optionName =
      typeof selectedOption === 'string'
        ? selectedOption
        : selectedOption?.name || selectedOption?.label || '';
    const option = options.find((item) => item.name === optionName);
    return sum + (option?.hasCost ? Number(option.cost) || 0 : 0);
  }, 0);
};

const validateComboSideSelections = ({ menuItem, selectedComboSides, itemName }) => {
  const options = Array.isArray(menuItem?.comboSideOptions)
    ? menuItem.comboSideOptions.filter((option) => option)
    : [];
  const requiredCount = Math.min(
    Math.max(Number(menuItem?.comboSidesPerOrder) || 1, 1),
    options.length,
    5
  );
  const selected = Array.isArray(selectedComboSides) ? selectedComboSides : [];

  if (!options.length) {
    return [];
  }

  if (selected.length !== requiredCount) {
    throw new Error(
      `Please select exactly ${requiredCount} side${
        requiredCount === 1 ? '' : 's'
      } for the "${itemName}"`
    );
  }

  const invalidOption = selected.find(
    (selectedOption) => !options.includes(selectedOption)
  );

  if (invalidOption) {
    throw new Error(
      `Invalid side "${invalidOption}" selected for the "${itemName}"`
    );
  }

  return selected;
};

const getComboSideSelectionCost = (menuItem, selectedComboSides) => {
  const pricedOptions = Array.isArray(menuItem?.comboSideOptionCosts)
    ? menuItem.comboSideOptionCosts
    : [];
  return (Array.isArray(selectedComboSides) ? selectedComboSides : []).reduce(
    (sum, selectedName) => {
      const option = pricedOptions.find(
        (candidate) => candidate?.name === selectedName
      );
      return sum + (option?.hasCost ? Number(option.cost) || 0 : 0);
    },
    0
  );
};

const getComboChildMenuItem = (subItem) => {
  if (subItem?.menuItem && typeof subItem.menuItem === 'object') {
    return subItem.menuItem;
  }
  if (subItem?.itemId && typeof subItem.itemId === 'object') {
    return subItem.itemId;
  }
  return subItem;
};

const buildValidatedComboItems = ({ parentMenuItem, comboItems = [], itemName }) => {
  const subItems = Array.isArray(parentMenuItem?.subItem) ? parentMenuItem.subItem : [];
  const includedSubItems = subItems.filter((subItem) => !subItem?.isAddOn);
  const requestedItems = Array.isArray(comboItems) ? comboItems : [];
  const resolvedItems = resolveRequestedComboSelections(subItems, requestedItems);
  const requestedIncludedItems = resolvedItems.filter(
    (selection) => selection.configuredItem && !selection.isAddOn
  );
  const requiredCount = Math.min(
    Math.max(Number(parentMenuItem?.comboSidesPerOrder) || 1, 1),
    includedSubItems.length,
    5
  );
  if (requestedIncludedItems.length !== requiredCount) {
    throw new Error(
      `Please select exactly ${requiredCount} combo item${requiredCount === 1 ? '' : 's'} for the "${itemName}"`
    );
  }

  return resolvedItems
    .map(({ requestedItem: comboItem, configuredItem: subItemMatch }) => {
      if (!subItemMatch) {
        throw new Error(`That item is not available with the "${itemName}" combo`);
      }

      const childMenuItem = getComboChildMenuItem(subItemMatch);
      const childName = childMenuItem?.name || itemName;
      const selectedFlavors = Array.isArray(comboItem.selectedFlavors)
        ? comboItem.selectedFlavors
        : [];
      const selectedToppings = Array.isArray(comboItem.selectedToppings)
        ? comboItem.selectedToppings
        : [];
      const selectedComboSides =
        childMenuItem?.itemType === 'COMBO'
          ? validateComboSideSelections({
              menuItem: childMenuItem,
              selectedComboSides: comboItem.selectedComboSides,
              itemName: childName,
            })
          : [];

      let selectedOptionCost = 0;
      selectedOptionCost += getComboSideSelectionCost(
        childMenuItem,
        selectedComboSides
      );

      if (childMenuItem?.hasFlavors) {
        selectedOptionCost += validateSelectionsAndGetCost({
          menuItem: childMenuItem,
          selectedOptions: selectedFlavors,
          type: 'flavor',
          requiredCount: childMenuItem.flavorsPerOrder || 1,
          itemName: childName,
        });
      }

      if (childMenuItem?.hasToppings) {
        selectedOptionCost += validateSelectionsAndGetCost({
          menuItem: childMenuItem,
          selectedOptions: selectedToppings,
          type: 'topping',
          requiredCount: childMenuItem.toppingsPerOrder || 1,
          itemName: childName,
        });
      }

      return {
        ...childMenuItem,
        _id: getComboChildId(subItemMatch),
        comboMenuItemId: getComboChildId(subItemMatch),
        qty: comboItem.qty || 1,
        isAddOn: !!subItemMatch?.isAddOn,
        // Included Combo Details may carry a configured surcharge. Optional
        // Add Ons always charge the selected item's own menu price instead.
        hasAdditionalCost: !subItemMatch?.isAddOn && !!subItemMatch?.hasAdditionalCost,
        additionalCost: !subItemMatch?.isAddOn && subItemMatch?.hasAdditionalCost
          ? Number(subItemMatch?.additionalCost) || 0
          : 0,
        total:
          (selectedOptionCost + (subItemMatch?.isAddOn
            ? Number(childMenuItem?.price) || 0
            : subItemMatch?.hasAdditionalCost
              ? Number(subItemMatch?.additionalCost) || 0
              : 0)) * Math.max(1, Number(comboItem.qty) || 1),
        selectedFlavors: childMenuItem?.hasFlavors ? selectedFlavors : [],
        selectedToppings: childMenuItem?.hasToppings ? selectedToppings : [],
        selectedComboSides,
        customization:
          childMenuItem?.allowCustomize && comboItem.customization
            ? comboItem.customization
            : null,
      };
    })
    .filter(Boolean);
};
/**
 * To add new entry to given collection
 * Support POST request
 *
 * @param req
 * @param res
 * @param next
 * @returns {Promise<*>}
 */
exports.validateOrder = async (req, res, next) => {
  try {
    const {
      body: {
        foodTruckId,
        deliveryTime,
        deliveryDate,
        items,
        locationId,
        truckUnitId = null,
        couponId,
        taxAmount = 0,
        tax,
        tip,
        tips,
        tipsAmount = 0,
        deliveryFee,
        fulfillmentType = 'PICKUP',
        deliveryAddress = null,
        deliveryLat = null,
        deliveryLong = null,
        availabilityId,
        paymentMethod,
        orderSource: incomingOrderSource = 'CUSTOMER_APP',
      },
      user,
    } = req;
    const orderSource = normalizeWalkUpOrderSource(user, incomingOrderSource);
    const vendorPosOrder = isVendorPosOrder(user, orderSource);
    const applyGatewayFee = paymentMethod
      ? isGatewayPaymentMethod(paymentMethod)
      : !vendorPosOrder;
    if (['VENDOR', 'EMPLOYEE'].includes(user?.userType) && !vendorPosOrder) {
      return res.error(new Error('Vendor orders must use the POS flow'), 403);
    }
    let normalizedTaxAmount = toMoney(tax ?? taxAmount);
    let normalizedDeliveryFee = normalizeDeliveryFee(fulfillmentType, deliveryFee);
    const normalizedDriverTip = normalizeDriverTip(fulfillmentType, tip, tips);
    const normalizedFoodTruckTip = toMoney(tipsAmount);

    const menuIds = {};
    const foodTruck = await FoodTruckService.getById(foodTruckId);
    if (!foodTruck) {
      return res.error(new Error('No food truck found'), 409);
    }
    const settings = await SettingService.getByData({}, { singleResult: true });
    if (
      vendorPosOrder &&
      !assertPosActorFoodTruckAccess(user, foodTruck, locationId)
    ) {
      return res.error(new Error('Food truck not found or access denied'), 404);
    }
    const vendorTierAtTransaction = vendorPosOrder
      ? await assertVendorPosAccess(foodTruck, paymentMethod || 'CASH', user.userType)
      : null;
    if (vendorPosOrder) {
      await assertActiveEmployeeSession(user);
      await touchEmployeeSession(user);
    }

    if (availabilityId) {
      const avl = !!(foodTruck.availability || []).find(
        (itm) => itm._id.toString() === availabilityId
      );
      if (!avl) {
        return res.error(new Error('Availability mismatch'), 409);
      }
    } else if (
      !vendorPosOrder &&
      !isLocationOpenForNormalOrdering(foodTruck, locationId)
    ) {
      return res.error(
        new Error('This location is closed for normal ordering'),
        409
      );
    }

    const orderTruckUnit = resolveOrderTruckUnit({
      foodTruck,
      locationId,
      truckUnitId,
      user,
    });
    if (!orderTruckUnit) {
      return res.error(new Error('Select an active food truck for this order.'), 409);
    }

    let deliveryValidation = null;
    if (fulfillmentType === 'DELIVERY') {
      try {
        deliveryValidation = await validateDeliveryEligibility({
          foodTruck,
          settings,
          locationId,
          truckUnitId,
          user,
          deliveryAddress,
          deliveryLat,
          deliveryLong,
          orderId: null,
          shipdayRequestSent: false,
        });
      } catch (error) {
        if (error.isDeliveryValidationError) {
          return sendDeliveryValidationError(res, error);
        }
        throw error;
      }
    }

    (
      await MenuItemService.getWithFoodTruck({
        userId: foodTruck.userId,
        _id: {
          $in: items.map((it) => new mongoose.Types.ObjectId(it.menuItemId)),
        },
      })
    ).forEach((item) => {
      menuIds[item._id.toString()] = item;
    });

    const requestedMenuItemCount = new Set(
      items.map((item) => String(item.menuItemId))
    ).size;
    if (requestedMenuItemCount !== Object.keys(menuIds).length) {
      return res.error(new Error('Order items mismatched'), 409);
    }
    const unavailableMenuItem = Object.values(menuIds).find(
      (menuItem) =>
        !isMenuTreeAvailableForTruck(menuItem, orderTruckUnit._id, foodTruck)
    );
    if (unavailableMenuItem) {
      return res.error(
        new Error(
          `"${unavailableMenuItem.name}" is not available from the selected food truck.`
        ),
        409
      );
    }

    const menuItems = [];
    let subTotal = 0;
    try {
      items.forEach((item) => {
        console.log('item', item);
        console.log('item', menuIds[item.menuItemId]);
        if (menuIds[item.menuItemId]) {
          if (item.qty < menuIds[item.menuItemId].minQty) {
            throw `Minimum quantity must be ${
              menuIds[item.menuItemId].minQty
            } for the "${menuIds[item.menuItemId].name}"`;
          }
          if (item.qty > menuIds[item.menuItemId].maxQty) {
            throw `Maximum quantity must be ${
              menuIds[item.menuItemId].maxQty
            } for the "${menuIds[item.menuItemId].name}"`;
          }
          const price = menuIds[item.menuItemId].price;
          const name = menuIds[item.menuItemId].name;
          const imgUrls = menuIds[item.menuItemId].imgUrls;
          const description = menuIds[item.menuItemId].description;
          const bogoItemsatrray = menuIds[item.menuItemId].bogoItems;
          const discountType = menuIds[item.menuItemId].discountType;
          const subItemarray = menuIds[item.menuItemId].subItem;
          const itemType = menuIds[item.menuItemId].itemType;
          const allowCustomize = !!menuIds[item.menuItemId].allowCustomize;
          const hasFlavors = menuIds[item.menuItemId].hasFlavors;
          const flavorsPerOrder = menuIds[item.menuItemId].flavorsPerOrder || 1;
          const selectedFlavors = Array.isArray(item.selectedFlavors)
            ? item.selectedFlavors
            : [];
          const hasToppings = menuIds[item.menuItemId].hasToppings;
          const toppingsPerOrder =
            menuIds[item.menuItemId].toppingsPerOrder || 1;
          const selectedToppings = Array.isArray(item.selectedToppings)
            ? item.selectedToppings
            : [];
          const selectedDiscountFlavors = Array.isArray(
            item.selectedDiscountFlavors
          )
            ? item.selectedDiscountFlavors
            : [];
          const selectedDiscountToppings = Array.isArray(
            item.selectedDiscountToppings
          )
            ? item.selectedDiscountToppings
            : [];
          const discountSourceItem = getDiscountSourceItem(
            menuIds[item.menuItemId]
          );
          const selectedDiscountCustomization =
            discountSourceItem?.allowCustomize
              ? item.selectedDiscountCustomization || null
              : null;
          const selectedDiscountComboSides =
            discountSourceItem?.itemType === 'COMBO'
              ? validateComboSideSelections({
                  menuItem: discountSourceItem,
                  selectedComboSides: item.selectedDiscountComboSides,
                  itemName: discountSourceItem?.name || name,
                })
              : [];
          const selectedComboSides =
            itemType === 'COMBO'
              ? validateComboSideSelections({
                  menuItem: menuIds[item.menuItemId],
                  selectedComboSides: item.selectedComboSides,
                  itemName: name,
                })
              : [];
          let selectedOptionsCost = 0;
          let selectedDiscountOptionsCost = 0;
          selectedOptionsCost += getComboSideSelectionCost(
            menuIds[item.menuItemId],
            selectedComboSides
          );
          selectedDiscountOptionsCost += getComboSideSelectionCost(
            discountSourceItem,
            selectedDiscountComboSides
          );

          if (hasFlavors) {
            selectedOptionsCost += validateSelectionsAndGetCost({
              menuItem: menuIds[item.menuItemId],
              selectedOptions: selectedFlavors,
              type: 'flavor',
              requiredCount: flavorsPerOrder,
              itemName: name,
            });
          }

          if (discountSourceItem?.hasFlavors) {
            selectedDiscountOptionsCost += validateSelectionsAndGetCost({
              menuItem: discountSourceItem,
              selectedOptions: selectedDiscountFlavors,
              type: 'flavor',
              requiredCount: discountSourceItem.flavorsPerOrder || 1,
              itemName: discountSourceItem?.name || name,
            });
          }

          if (hasToppings) {
            selectedOptionsCost += validateSelectionsAndGetCost({
              menuItem: menuIds[item.menuItemId],
              selectedOptions: selectedToppings,
              type: 'topping',
              requiredCount: toppingsPerOrder,
              itemName: name,
            });
          }

          if (discountSourceItem?.hasToppings) {
            selectedDiscountOptionsCost += validateSelectionsAndGetCost({
              menuItem: discountSourceItem,
              selectedOptions: selectedDiscountToppings,
              type: 'topping',
              requiredCount: discountSourceItem.toppingsPerOrder || 1,
              itemName: discountSourceItem?.name || name,
            });
          }

          // Handle combo items
          let comboItemsWithDetails = [];
          let comboSubtotal = 0;
          if (itemType === 'COMBO') {
            comboItemsWithDetails = buildValidatedComboItems({
              parentMenuItem: menuIds[item.menuItemId],
              comboItems: item.comboItems || [],
              itemName: name,
            });
            comboSubtotal = comboItemsWithDetails.reduce(
              (sum, comboItem) => sum + (Number(comboItem.total) || 0),
              0
            );
          }

          // Clone original data (so we don't mutate the original menu item)
          let updatedFullMenuItemData = { ...menuIds[item.menuItemId] };
          const unitPrice = price + selectedOptionsCost;
          const mainSubtotal = unitPrice * item.qty;
          let itemTotal = mainSubtotal;

          const discountRules = menuIds[item.menuItemId].discountRules;

          // Add combo items to fullMenuItemData
          if (itemType === 'COMBO' && comboItemsWithDetails.length > 0) {
            updatedFullMenuItemData.comboItems = comboItemsWithDetails;
          }
          const selectedDiscountSubItems =
            discountSourceItem?.itemType === 'COMBO'
              ? buildValidatedComboItems({
                  parentMenuItem: discountSourceItem,
                  comboItems: item.selectedDiscountSubItems || [],
                  itemName: discountSourceItem?.name || name,
                })
              : [];
          selectedDiscountOptionsCost += selectedDiscountSubItems.reduce(
            (sum, comboItem) =>
              sum +
              (Number(comboItem.total) || 0) /
                Math.max(1, Number(comboItem.qty) || 1),
            0
          );
          if (selectedDiscountSubItems.length > 0) {
            updatedFullMenuItemData.selectedDiscountSubItems =
              selectedDiscountSubItems;
          }

          if (discountRules && discountRules.discount > 0) {
            const rewardBasePrice = Number(
              discountSourceItem?.price ?? price
            ) || 0;
            const bogoPricing = calculateRuleBasedBogoPricing({
              primaryUnitPrice: unitPrice,
              quantity: item.qty,
              rewardBasePrice,
              rewardOptionsCost: selectedDiscountOptionsCost,
              discountRules,
            });
            const rewardItems = bogoPricing.rewardQuantity;
            const rewardLinePrice = bogoPricing.rewardUnitPrice;
            const discountVal = Number(discountRules.discount) || 0;

            itemTotal = bogoPricing.totalBeforeRounding;

            // Update bogoItems in updatedFullMenuItemData for front-end display
            updatedFullMenuItemData.bogoItems = (
              Array.isArray(bogoItemsatrray) && bogoItemsatrray.length
                ? bogoItemsatrray
                : [{ itemId: item.menuItemId, isSameItem: true }]
            ).map((bogo) => ({
                ...bogo,
                itemId: bogo.isSameItem ? item.menuItemId : bogo.itemId,
                name: bogo.isSameItem ? name : bogo.name,
                price: rewardLinePrice,
                qty: rewardItems,
                discountVal: discountVal,
                allowCustomize: discountSourceItem?.allowCustomize,
                hasFlavors: discountSourceItem?.hasFlavors,
                hasToppings: discountSourceItem?.hasToppings,
                itemType: discountSourceItem?.itemType,
                comboSideOptions: discountSourceItem?.comboSideOptions,
                comboSidesPerOrder: discountSourceItem?.comboSidesPerOrder,
              }));
          } else {
            // Fallback to old logic if no discountRules
            // ✅ Only replace bogoItems if discount type is "bogo"
            if (discountType && discountType === 'BOGO') {
              updatedFullMenuItemData = {
                ...updatedFullMenuItemData,
                bogoItems: Array.isArray(bogoItemsatrray)
                  ? bogoItemsatrray.map((bogo) => ({
                      ...bogo,
                      price: bogo.isSameItem
                        ? selectedDiscountOptionsCost
                        : bogo.price,
                      qty: item.qty, // update quantity same as parent
                    }))
                  : [],
              };
            }
            // ---------- BOGOHO Discount (Buy One Get One Half Off) ----------
            if (
              !(discountRules && discountRules.discount > 0) &&
              discountType &&
              discountType === 'BOGOHO'
            ) {
              updatedFullMenuItemData = {
                ...updatedFullMenuItemData,
                bogoItems: Array.isArray(bogoItemsatrray)
                  ? bogoItemsatrray.map((bogo) => {
                      const halfPrice = bogo.price / 2;
                      // const bogoTotal = halfPrice * item.qty;
                      const bogoTotal = 0;
                      return {
                        ...bogo,
                        qty: item.qty,
                        halfPrice,
                        total: bogoTotal,
                      };
                    })
                  : [],
              };
              itemTotal =
                mainSubtotal +
                ((Number(discountSourceItem?.price ?? price) || 0) * 0.5 +
                  selectedDiscountOptionsCost) *
                  item.qty;
            }

            if (discountType === 'BOGO') {
              itemTotal = mainSubtotal + selectedDiscountOptionsCost * item.qty;
            } else if (discountType === 'BOGOHO') {
              itemTotal =
                mainSubtotal +
                ((Number(discountSourceItem?.price ?? price) || 0) * 0.5 +
                  selectedDiscountOptionsCost) *
                  item.qty;
            } else {
              itemTotal = mainSubtotal;
            }
          }

          itemTotal = roundCurrency(itemTotal + comboSubtotal);

          menuItems.push({
            menuItemId: item.menuItemId,
            customization: allowCustomize ? item.customization || null : null,
            selectedFlavors: hasFlavors ? selectedFlavors : [],
            selectedToppings: hasToppings ? selectedToppings : [],
            selectedDiscountFlavors: discountSourceItem?.hasFlavors
              ? selectedDiscountFlavors
              : [],
            selectedDiscountToppings: discountSourceItem?.hasToppings
              ? selectedDiscountToppings
              : [],
            selectedDiscountCustomization,
            selectedDiscountComboSides,
            selectedDiscountSubItems,
            selectedComboSides,
            optionsTotal: selectedOptionsCost,
            price: unitPrice,
            name: name,
            imgUrls: imgUrls,
            description: description,
            qty: item.qty,
            discountType: discountType || null,
            comboItems: comboItemsWithDetails,
            comboSubtotal: comboSubtotal,
            fullMenuItemData: updatedFullMenuItemData,
            total: itemTotal,
          });

          subTotal += itemTotal;

          // Add combo items subtotal
          // subTotal += comboSubtotal;
        }
      });
    } catch (e) {
      console.error('Order validation failed', {
        message: e.message,
        stack: e.stack,
        foodTruckId: req.body?.foodTruckId,
        locationId: req.body?.locationId,
        orderSource: req.body?.orderSource,
        items: Array.isArray(req.body?.items)
          ? req.body.items.map((item) => ({
              menuItemId: item.menuItemId,
              qty: item.qty,
              selectedFlavors: item.selectedFlavors,
              selectedToppings: item.selectedToppings,
              comboItems: Array.isArray(item.comboItems)
                ? item.comboItems.map((comboItem) => ({
                    comboMenuItemId: comboItem.comboMenuItemId,
                    qty: comboItem.qty,
                    isAddOn: comboItem.isAddOn,
                    selectedFlavors: comboItem.selectedFlavors,
                    selectedToppings: comboItem.selectedToppings,
                    selectedComboSides: comboItem.selectedComboSides,
                  }))
                : [],
            }))
          : [],
      });
      return res.error(new Error(e.message), 409);
    }

    let disAmount = 0;
    if (couponId) {
      const coupon = await CouponService.getById(couponId);
      if (!coupon) {
        return res.error(new Error('Coupon not found'), 409);
      }

      const now = new Date();
      if (
        !coupon.isActive ||
        coupon.status === 'ARCHIVED' ||
        (coupon.validFrom && new Date(coupon.validFrom) > now) ||
        (coupon.validTill && new Date(coupon.validTill) < now)
      ) {
        return res.error(new Error('Invalid or expired coupon'), 409);
      }

      const usageCount = await CouponUsageService.getCount({
        couponId: coupon._id,
        deletedAt: null,
        userId: user._id,
      });

      if (coupon.usageLimit === 'ONCE' && usageCount >= 1) {
        return res.error(
          new Error('You can use this coupon only one time'),
          409
        );
      }

      if (coupon.usageLimit === 'ONCE' && usageCount >= 2) {
        return res.error(
          new Error('You can use this coupon only two time'),
          409
        );
      }

      if (coupon.usageLimit === 'MONTHLY' && usageCount >= 1) {
        return res.error(
          new Error('You can use this coupon only one time per month'),
          409
        );
      }

      if (coupon.type === 'FIXED' && coupon.value > subTotal) {
        return res.error(new Error('You can not apply this coupon'), 409);
      }

      if (coupon.type === 'PERCENTAGE') {
        disAmount = +Number((coupon.value * subTotal) / 100).toFixed(2);
        if (coupon.maxDiscount > 0) {
          disAmount = Math.min(disAmount, coupon.maxDiscount);
        }
      } else {
        disAmount = Math.min(Number(coupon.value) || 0, subTotal);
      }
    }

    const taxableFoodAmount = Math.max(0, subTotal - disAmount);
    const customerFeeTier = getCustomerFeeTier(taxableFoodAmount);
    normalizedDeliveryFee = normalizeDeliveryFee(
      fulfillmentType,
      deliveryFee,
      taxableFoodAmount
    );
    let paymentProcessingFee = calculatePlatformServiceFee({
      subtotalAfterDiscount: taxableFoodAmount,
      foodTruckTip: normalizedFoodTruckTip,
      applyFee: applyGatewayFee,
      includeTip: vendorPosOrder && paymentMethod === 'TAP_TO_PAY',
      serviceFeeRate: vendorPosOrder
        ? DEFAULT_PLATFORM_SERVICE_FEE_RATE
        : customerFeeTier.serviceFeeRate,
    });
    const avalaraTax = await calculateAvalaraOrderTax({
      foodTruck,
      locationId,
      fulfillmentType,
      deliveryAddress,
      deliveryLat,
      deliveryLong,
      foodAmount: taxableFoodAmount,
      deliveryFee: normalizedDeliveryFee,
      serviceFee: paymentProcessingFee,
      type: 'SalesOrder',
      commit: false,
      customerCode: user?._id?.toString(),
    });
    if (avalaraTax.result?.success) {
      normalizedTaxAmount = toMoney(avalaraTax.result.totalTax);
    }

    let total =
      subTotal -
      disAmount +
      normalizedDeliveryFee +
      paymentProcessingFee +
      normalizedTaxAmount +
      normalizedDriverTip;
    const loc = avalaraTax.loc;
    total = roundCurrency(total + normalizedFoodTruckTip);

    // const counter = await OrderCounterService.updateTheCounter(foodTruck?._id);

    // Check for free dessert eligibility (one-time per user)
    let freeDessertAmount = 0;
    let isFreeDessertEligible = false;

    if (
      !vendorPosOrder &&
      settings?.isFreeDessertEnabled &&
      settings?.freeDessertAmount > 0 &&
      settings?.freeDessertOrderCount > 0
    ) {
      // Count user's completed orders and prior redemptions
      const completedOrders = await Service.getCount({
        userId: user._id,
        orderStatus: { $in: ['DELIVERED', 'COMPLETED'] },
        deletedAt: null,
      });
      const appliedRedemptions = await Service.getCount({
        userId: user._id,
        freeDessertApplied: true,
        deletedAt: null,
      });

      const threshold = Number(settings.freeDessertOrderCount);
      const nextOrderNumber = completedOrders + 1;
      const maxEligibleRedemptions = Math.floor(nextOrderNumber / threshold);

      // Eligible only on exact multiples of the threshold and
      // if user hasn't yet used all redemptions unlocked up to this multiple
      if (
        nextOrderNumber % threshold === 0 &&
        appliedRedemptions < maxEligibleRedemptions
      ) {
        isFreeDessertEligible = true;
        freeDessertAmount = settings.freeDessertAmount;

        // Apply free dessert discount
        total -= freeDessertAmount;
        if (total < 0) total = 0; // Ensure total doesn't go negative
      }
    }
    const orderPlaceData = {
      foodTruckId: foodTruck?._id,
      userId:
        vendorPosOrder && user.userType === 'EMPLOYEE'
          ? user.vendor_user_id
          : user._id,
      createdByUserId:
        vendorPosOrder && user.userType === 'VENDOR' ? user._id : null,
      createdByEmployeeInternalId:
        vendorPosOrder && user.userType === 'EMPLOYEE'
          ? user.employee_internal_id
          : null,
      ...buildWalkUpAuditFields({
        user,
        foodTruck,
        locationId,
        truckUnitId,
        orderSource,
        paymentMethod: paymentMethod || 'CASH',
        plan: vendorTierAtTransaction,
      }),
      orderSource,
      locationId,
      deliveryTime: deliveryTime || null,
      deliveryDate: deliveryDate || null,
      fulfillmentType,
      deliveryAddress:
        fulfillmentType === 'DELIVERY' ? deliveryAddress || null : null,
      deliveryLat: fulfillmentType === 'DELIVERY' ? deliveryLat || null : null,
      deliveryLong:
        fulfillmentType === 'DELIVERY' ? deliveryLong || null : null,
      deliveryDistanceMiles: deliveryValidation?.calculatedMiles || null,
      deliveryRadiusMiles: deliveryValidation?.maximumMiles || null,
      deliveryValidation: deliveryValidation
        ? {
            eligible: deliveryValidation.eligible,
            calculatedMiles: deliveryValidation.calculatedMiles,
            maximumMiles: deliveryValidation.maximumMiles,
            pickupAddressSource: deliveryValidation.pickup?.source,
            pickupAddress: deliveryValidation.pickup?.address,
            pickupLatitude: deliveryValidation.pickup?.latitude,
            pickupLongitude: deliveryValidation.pickup?.longitude,
            businessHours: deliveryValidation.businessHours,
          }
        : null,
      couponId,
      availabilityId,
      items: menuItems,
      subTotal: subTotal,
      subtotal: subTotal,
      discount: disAmount,
      // totalAfterDiscount: subTotal + taxAmount - disAmount,
      totalAfterDiscount: subTotal - disAmount,
      taxAmount: normalizedTaxAmount,
      tax: normalizedTaxAmount,
      deliveryFee: normalizedDeliveryFee,
      tip: normalizedDriverTip,
      tips: normalizedDriverTip,
      tipsAmount: normalizedFoodTruckTip,
      paymentProcessingFee,
      totalOrderCost: total,
      total,
      avalaraTaxAmount: avalaraTax.result?.success
        ? normalizedTaxAmount
        : undefined,
      avalaraEstimateStatus: avalaraTax.result?.success ? 'SUCCESS' : 'FAILED',
      avalaraEstimateError: avalaraTax.result?.success
        ? null
        : { message: avalaraTax.result?.message || 'Avalara estimate failed' },
      avalaraEstimateResponse: avalaraTax.result?.data || null,
      freeDessertAmount,
      isFreeDessertEligible,
      freeDessertApplied: isFreeDessertEligible,
      orderStatus: vendorPosOrder ? 'PREPARING' : 'PLACED',
      status: vendorPosOrder ? 'PREPARING' : 'PLACED',
      statusTime: buildInitialStatusTime(
        vendorPosOrder ? 'PREPARING' : 'PLACED'
      ),
    };
    // const data = await Service.create(orderPlaceData);

    return res.data(
      { [`${entityName.toLocaleLowerCase()}`]: orderPlaceData },
      `${entityName} validate successfully`
    );
  } catch (e) {
    return next(e);
  }
};

exports.paymentCheckout = async (req, res, next) => {
  try {
    const {
      body: {
        applePayToken = 'd',
        googlePayToken,
        paymentData,
        paymentMethod = 'APPLE_PAY',
        amount,
        taxAmount = 0,
        subTotal = 0,
        foodTruckId,
        orderNumber,
        billingAddress,
      },
      user,
    } = req;
    const isApplePay = isApplePayCheckout(req.body);

    if (isApplePay) {
      console.info('[ApplePayCheckout] request_shape',
        getApplePayCheckoutRequestShape(req.body));
    }

    if (!amount || !user) {
      if (isApplePay) {
        console.warn('[ApplePayCheckout] rejected_before_cybersource', {
          reason: 'AMOUNT_OR_USER_MISSING',
          ...getApplePayCheckoutRequestShape(req.body),
        });
      }
      return res.error(new Error('amount and user are required'), 400);
    }

    const userId =
      user.userType === 'EMPLOYEE' ? user.vendor_user_id || user._id : user._id;
    const email = user.email;
    const firstName = user.firstName || 'Employee';
    const lastName = user.lastName || '';

    // const opaqueToken = applePayToken || googlePayToken;
    const opaqueToken = paymentData;
    // console.log(typeof(base64String));
    // console.log("applePayToken",typeof(applePayToken));

    if (!opaqueToken) {
      if (isApplePay) {
        console.warn('[ApplePayCheckout] rejected_before_cybersource', {
          reason: 'PAYMENT_TOKEN_MISSING',
          ...getApplePayCheckoutRequestShape(req.body),
        });
      }
      return res.error(new Error('Payment token missing'), 400);
    }
    if (paymentMethod === 'TAP_TO_PAY') {
      await assertVendorTapToPayAccess(user);
    }

    const isTapToPaySandboxBypass =
      paymentMethod === 'TAP_TO_PAY' &&
      opaqueToken === 'MOCK_TOKEN_SUCCESS_SANDBOX_ABELL_DEV';

    if (isTapToPaySandboxBypass) {
      console.log(
        '[TapToPay Test] Frontend sandbox token detected. Bypassing live gateway handshake.'
      );

      const sandboxInvoiceNumber =
        orderNumber && foodTruckId
          ? `${orderNumber}-${String(foodTruckId).slice(-6)}`
          : `INV-${Date.now()}`;

      return res.data(
        {
          paymentsData: {
            userId,
            transactionId: `tap_to_pay_sandbox_${Date.now()}`,
            authCode: 'SANDBOX_APPROVED',
            status: 'settled',
            amount,
            taxAmount,
            subTotal,
            paymentMethod,
            mode: 'sandbox',
            invoiceNumber: sandboxInvoiceNumber,
            accountNumber: 'XXXX1111',
            accountType: 'VISA',
            date: new Date().toISOString(),
          },
        },
        'Payment checkout was successful'
      );
    }
    if (!['APPLE_PAY', 'GOOGLE_PAY'].includes(paymentMethod)) {
      return res.error(new Error('Direct payment checkout supports wallet payments only.'), 400);
    }
    //  CHARGE PAYMENT
    const chargeResp = paymentMethod === 'APPLE_PAY'
      ? await CyberSourceApplePayHelper.chargeApplePay({
          paymentData,
          amount,
          referenceCode: orderNumber || `order-${userId}`,
          firstName,
          lastName,
          email,
          phone: user.mobileNumber,
          billingAddress,
        })
      : await CyberSourceGooglePayHelper.chargeGooglePay({
          paymentData,
          amount,
          referenceCode: orderNumber || `order-${userId}`,
          firstName: billingAddress?.firstName || firstName,
          lastName: billingAddress?.lastName || lastName,
          email: billingAddress?.email || email,
          phone: billingAddress?.phone || user.mobileNumber,
          billingAddress,
        });

    //  LOG PAYMENT ATTEMPT
    await PaymentsLogService.create({
      userId,
      type: 'CHECKOUT',
      requestPayload: {
        opaqueToken: opaqueToken ? '[REDACTED]' : null,
        amount,
        taxAmount,
        subTotal,
        paymentMethod,
      },
      paymentMethod: paymentMethod,
      responsePayload: sanitizePaymentLogPayload(chargeResp),
      mode: chargeResp.env,
      level: chargeResp?.level || null,
      amount: Number(amount),
      transactionId:
        chargeResp?.transactionId || chargeResp?.fullResponse?.transId || null,
      authCode:
        chargeResp?.authCode || chargeResp?.fullResponse?.authCode || null,
      response_type: 'charge',
      invoiceNumber: chargeResp?.invoiceNumber,
      accountNumber: chargeResp.accountNumber || null,
      accountType: chargeResp.accountType || null,
      success: chargeResp.success ? true : false,
      errorCode: chargeResp.success ? null : chargeResp.code,
      errorMessage: chargeResp.success ? null : chargeResp.message,
    });

    // PAYMENT FAILED
    if (!chargeResp.success) {
      if (isApplePay) {
        console.warn('[ApplePayCheckout] rejected_after_cybersource', {
          reason: chargeResp?.code || 'CYBERSOURCE_APPLE_PAY_FAILED',
          correlation_id: chargeResp?.correlationId || null,
          ...getApplePayCheckoutRequestShape(req.body),
        });
      }
      const failedData = {
        userId,
        transactionId:
          chargeResp?.transactionId ||
          chargeResp?.fullResponse?.transId ||
          null,
        amount,
        taxAmount,
        subTotal,
        paymentMethod,
        mode: chargeResp.env,
        invoiceNumber: chargeResp?.invoiceNumber,
        errorCode: chargeResp.success ? null : chargeResp.code,
        errorMessage: chargeResp.success ? null : chargeResp.message,
        date: new Date().toISOString(),
      };

      try {
        if (user) {
          // await MailHelper.sendPaymentsSuccessAndFailed(user,false,failedData);
        }
      } catch (e) {}

      return res.error(new Error(chargeResp.message || 'Payment failed'), 400);
    }

    // SUCCESS RESPONSE

    const data = {
      userId,
      transactionId: chargeResp.transactionId,
      authCode: chargeResp.authCode,
      amount,
      taxAmount,
      subTotal,
      paymentMethod,
      mode: chargeResp.env,
      invoiceNumber: chargeResp?.invoiceNumber,
      accountNumber: chargeResp.accountNumber || null,
      accountType: chargeResp.accountType || null,
      date: new Date().toISOString(),
    };
    try {
      if (chargeResp.success && user) {
        await MailHelper.sendPaymentsSuccessAndFailed(user, true, data);
      }
    } catch (e) {}

    return res.data({ paymentsData: data }, `Payment checkout was successful`);
  } catch (err) {
    next(err);
  }
};

// exports.paymentTransactionslist = async (req, res, next) => {
//   try {
//     console.log(req.query);
//     let {
//       query: { limit = 10, page = 1, search,status },
//       params: { id: _id },
//       user,
//     } = req;

//     // ========== GET BY ID ==========
//     if (_id) {
//       const result = await PaymentsLogService.getTransactionAllDetails(
//         1,
//         1,
//         user,
//         "",
//         _id
//       );

//       return res.data(
//         {
//           [`${entityName.toLowerCase()}`]: result.data[0] || null,
//         },
//         `${entityName} item`
//       );
//     }

//     // ========== LIST API ==========
//     const result = await PaymentsLogService.getTransactionAllDetails(
//       limit,
//       page,
//       user,
//       search,
//       null,
//       status
//     );

//     return res.data(
//       {
//         [`TransactionsList`]: result.data,
//         total: result.totalTransactions,
//         successCount: result.successCount,
//         failedCount: result.failedCount,
//         totalSuccessAmount: result.totalSuccessAmount,
//         page,
//         totalPages:
//           result.totalTransactions < limit
//             ? 1
//             : Math.ceil(result.totalTransactions / limit),
//       },
//       `Transactions list get successfully`
//     );
//   } catch (e) {
//     console.log(e);
//     return next(e);
//   }
// };

exports.paymentTransactionslist = async (req, res, next) => {
  try {
    let {
      query: {
        limit = 10,
        page = 1,
        search = '',
        status = null,
        transactionsType = null,
        startDate = null,
        endDate = null,
      },
      params: { id: _id },
      user,
    } = req;
    // Convert to numbers
    limit = Number(limit);
    page = Number(page);

    // Convert status properly (because query always comes as string)
    if (status === 'true') status = true;
    else if (status === 'false') status = false;
    else status = null; // all

    //  GET BY ID
    if (_id) {
      const result = await PaymentsLogService.getTransactionAllDetails(
        1,
        1,
        user,
        '',
        _id,
        null,
        null,
        null
      );

      return res.data(
        { transaction: result.data[0] || null },
        `Transaction item`
      );
    }

    //  LIST API
    const result = await PaymentsLogService.getTransactionAllDetails(
      limit,
      page,
      user,
      search,
      null,
      status,
      transactionsType,
      startDate,
      endDate
    );

    return res.data(
      {
        TransactionsList: result.data,
        total: result.totalTransactions,
        successCount: result.successCount,
        failedCount: result.failedCount,
        totalSuccessAmount: result.totalSuccessAmount,
        page,
        totalPages:
          result.totalTransactions < limit
            ? 1
            : Math.ceil(result.totalTransactions / limit),
      },
      `Transactions list fetched successfully`
    );
  } catch (e) {
    console.log(e);
    return next(e);
  }
};

exports.refundPayment = async (req, res, next) => {
  try {
    const { orderId, transactionId, amount } = req.body;

    const entityName = 'Order';

    if (!orderId || !transactionId || !amount) {
      return res.error(
        new Error('orderId, transactionId and amount required'),
        400
      );
    }

    // Get order details
    const order = await Service.getById(orderId);
    if (!order) {
      return res.error(new Error('Order not found'), 404);
    }

    const refundTransactionId = String(
      order.transactionId ||
        order.transaction_id ||
        order.paymentTransactionId ||
        ''
    );
    if (!refundTransactionId || String(transactionId) !== refundTransactionId) {
      return res.error(new Error('Refund transaction does not match the original order payment.'), 409);
    }

    if (refundTransactionId.startsWith('tap_to_pay_sandbox_')) {
      const requestedRefundAmount = toMoney(Number(amount) || 0);
      const refundableAmount = Math.max(
        0,
        toMoney((order.total || 0) - (order.tipsAmount || 0))
      );

      if (requestedRefundAmount <= 0) {
        return res.error(
          new Error('Refund amount must be greater than zero'),
          409
        );
      }

      if (requestedRefundAmount > refundableAmount) {
        return res.error(
          new Error('Refund amount exceeds refundable order amount'),
          400
        );
      }

      console.log(
        '🛠️ [TapToPay Test] Sandbox Tap to Pay refund detected. Bypassing live gateway handshake.'
      );

      const resp = {
        success: true,
        status: 'refunded',
        mode: 'sandbox',
        refundTransactionId: `refund_sandbox_${Date.now()}`,
        originalTransactionId: refundTransactionId,
        amount: requestedRefundAmount,
        reversedAmount: requestedRefundAmount,
        refundableAmount,
        message: 'Sandbox Tap to Pay refund mocked successfully.',
      };

      order.paymentStatus = 'REFUNDED';
      order.refundTransactionId = resp.refundTransactionId;
      order.refundDateTime = new Date();
      order.refundStatus = 'SUCCESS';
      order.refundReason = 'Manual refund';
      order.refundMode = 'REFUND';
      order.refundErrorMessage = null;
      await order.save();

      return res.data(
        { [entityName.toLowerCase()]: resp },
        `${entityName} refund processed successfully`
      );
    }

    if (!['APPLE_PAY', 'GOOGLE_PAY'].includes(order.paymentMethod)) {
      return res.error(new Error('Only Apple Pay and Google Pay refunds are supported by this route.'), 400);
    }
    const resp = await CyberSourceRefundHelper.processRefund({
      transactionId: refundTransactionId,
      amount,
      paymentMethod: order.paymentMethod,
    });

    // Create payment log only if not skipLog
    if (!resp.skipLog) {
      await PaymentsLogService.create({
        // userId: order.userId,
        // orderId: orderId,
        type: 'REFUND',
        mode: resp.env,
        level: resp?.level || null,
        amount: Number(amount),
        requestPayload: sanitizePaymentLogPayload(req.body),
        responsePayload: sanitizePaymentLogPayload(resp),
        transactionId: transactionId,
        uniqueId:
          resp?.refundTransactionId || resp?.fullResponse?.transId || null,
        authCode: resp?.authCode || resp?.fullResponse?.authCode || null,
        response_type: resp.success
          ? resp?.mode === 'void'
            ? 'VOID'
            : 'REFUND'
          : 'REFUND',

        accountNumber: resp.accountNumber || null,
        accountType: resp.accountType || null,
        success: resp.success ? true : false,
        errorCode: resp.success ? null : resp.code,
        errorMessage: resp.success ? null : resp.message,
      });
    }

    if (!resp.success) {
      return res.error(new Error(resp.message || 'Refund/void failed'), 400);
    }

    // Update order payment status and refund details
    if (resp.success) {
      order.paymentStatus = 'REFUNDED';
      order.refundTransactionId =
        resp?.refundTransactionId || resp?.fullResponse?.transId || null;
      order.refundDateTime = new Date();
      order.refundStatus = 'SUCCESS';
      order.refundReason = 'Manual refund';
      order.refundMode = resp?.mode === 'void' ? 'VOID' : 'REFUND';

      // Update original payment log
      try {
        const paymentLog = await PaymentsLogService.getByData(
          { transactionId, orderId, type: 'CHECKOUT', deletedAt: null },
          { singleResult: true }
        );
        if (paymentLog) {
          paymentLog.orderPaymentStatus = 'REFUNDED';
          await paymentLog.save();
        }
      } catch (err) {
        console.error('Payment log update failed:', err);
      }
    } else {
      order.refundStatus = 'FAILED';
      order.refundErrorMessage = resp.message;
    }
    await order.save();

    return res.data(
      { [entityName.toLowerCase()]: resp },
      `${entityName} refund processed successfully`
    );
  } catch (err) {
    next(err);
  }
};

/**
 * Customer-facing order help path.  The client never supplies a refund amount
 * or transaction identifier: both are derived from the owned order here.
 */
exports.submitCustomerSupportIssue = async (req, res, next) => {
  try {
    const { id: orderId } = req.params;
    const { issueType } = req.body;
    const order = await Service.getById(orderId);

    if (!order) {
      return res.error(new Error('Order not found'), 404);
    }
    if (String(order.userId) !== String(req.user?._id)) {
      return res.error(new Error('You can only request help for your own orders.'), 403);
    }

    const existingIssue = await CustomerOrderSupportIssueModel.findOne({ order_id: order._id });
    if (existingIssue) {
      return res.error(new Error('Help has already been requested for this order.'), 409);
    }

    const customer = req.user || {};
    const sendSupportEscalation = async (outcome) => {
      const smsResult = await SmsHelper.sendSms({
        to: SUPPORT_PHONE_NUMBER,
        body: buildSupportSmsBody({ order, customer, issueType, outcome }),
        metadata: { event: 'customer_order_support_escalation', orderId: String(order._id), issueType, outcome },
      });
      return smsResult;
    };

    if (issueType === 'OTHER') {
      const issue = await CustomerOrderSupportIssueModel.create({
        order_id: order._id,
        user_id: req.user._id,
        issue_type: issueType,
        outcome: 'ESCALATED',
      });
      await sendSupportEscalation('ESCALATED');
      issue.support_notified_at = new Date();
      await issue.save();
      return res.data(
        { outcome: 'ESCALATED', message: 'Support will be in touch to help with this order.' },
        'Order support request sent successfully'
      );
    }

    if (!isWithinRefundRequestWindow(order)) {
      const issue = await CustomerOrderSupportIssueModel.create({
        order_id: order._id,
        user_id: req.user._id,
        issue_type: issueType,
        outcome: 'ESCALATED',
      });
      await sendSupportEscalation('REFUND_WINDOW_EXPIRED');
      issue.support_notified_at = new Date();
      await issue.save();
      return res.data(
        {
          outcome: 'ESCALATED',
          message: 'Refund requests must be made within two hours of delivery or pickup. Support will be in touch to help with this order.',
        },
        'Order support request sent successfully'
      );
    }

    const since = new Date(Date.now() - ROLLING_WINDOW_MS);
    const priorIssueCount = await CustomerOrderSupportIssueModel.countDocuments({
      user_id: req.user._id,
      issue_type: { $in: ['FOOD_NOT_DELIVERED', 'FOOD_QUALITY'] },
      createdAt: { $gte: since },
      outcome: 'AUTO_REFUND',
    });
    const decision = getRefundDecision(priorIssueCount);

    if (decision.outcome === 'ESCALATED') {
      const issue = await CustomerOrderSupportIssueModel.create({
        order_id: order._id,
        user_id: req.user._id,
        issue_type: issueType,
        outcome: 'ESCALATED',
      });
      await sendSupportEscalation('REFUND_LIMIT_REACHED');
      issue.support_notified_at = new Date();
      await issue.save();
      return res.data({ outcome: 'ESCALATED', message: decision.message }, 'Order support request sent successfully');
    }

    const transactionId = String(order.transactionId || order.transaction_id || order.paymentTransactionId || '');
    const refundableAmount = Number((toMoney(order.total) * (decision.percentage / 100)).toFixed(2));
    if (
      order.paymentStatus === 'REFUNDED' ||
      order.refundStatus === 'SUCCESS' ||
      !['APPLE_PAY', 'GOOGLE_PAY'].includes(order.paymentMethod) ||
      !transactionId ||
      refundableAmount <= 0
    ) {
      const issue = await CustomerOrderSupportIssueModel.create({
        order_id: order._id,
        user_id: req.user._id,
        issue_type: issueType,
        outcome: 'ESCALATED',
      });
      await sendSupportEscalation('MANUAL_REFUND_REVIEW');
      issue.support_notified_at = new Date();
      await issue.save();
      return res.data(
        { outcome: 'ESCALATED', message: 'Support will be in touch to help with this order.' },
        'Order support request sent successfully'
      );
    }

    let issue;
    try {
      issue = await CustomerOrderSupportIssueModel.create({
        order_id: order._id,
        user_id: req.user._id,
        issue_type: issueType,
        outcome: 'AUTO_REFUND',
        refund_percentage: decision.percentage,
        refund_amount: refundableAmount,
      });
    } catch (error) {
      if (error?.code === 11000) {
        return res.error(new Error('Help has already been requested for this order.'), 409);
      }
      throw error;
    }

    let refund;
    try {
      refund = await CyberSourceRefundHelper.processRefund({
        transactionId,
        amount: refundableAmount,
        paymentMethod: order.paymentMethod,
      });
    } catch (error) {
      issue.outcome = 'REFUND_FAILED';
      await issue.save();
      await sendSupportEscalation('AUTOMATIC_REFUND_FAILED');
      return res.error(new Error('Your request has been sent to Support for review.'), 502);
    }

    try {
      await PaymentsLogService.create({
        userId: req.user._id,
        orderId: order._id,
        type: 'REFUND',
        mode: refund?.mode || null,
        amount: refundableAmount,
        paymentMethod: order.paymentMethod,
        requestPayload: { source: 'CUSTOMER_ORDER_SUPPORT', issueType, refundPercentage: decision.percentage },
        responsePayload: { success: Boolean(refund?.success), status: refund?.message || null },
        transactionId,
        uniqueId: refund?.refundTransactionId || null,
        response_type: 'REFUND',
        success: Boolean(refund?.success),
        errorMessage: refund?.success ? null : refund?.message || 'Refund/void failed',
      });
    } catch (logError) {
      console.error('Customer support refund payment log failed', { orderId: String(order._id), issueType, message: logError.message });
    }
    if (!refund.success) {
      issue.outcome = 'REFUND_FAILED';
      await issue.save();
      await sendSupportEscalation('AUTOMATIC_REFUND_FAILED');
      return res.error(new Error('Your request has been sent to Support for review.'), 502);
    }

    order.paymentStatus = 'REFUNDED';
    order.refundTransactionId = refund.refundTransactionId || refund?.fullResponse?.transId || null;
    order.refundDateTime = new Date();
    order.refundStatus = 'SUCCESS';
    order.refundReason = issueType === 'FOOD_NOT_DELIVERED' ? 'Food did not arrive' : 'Food was uncooked or stale';
    order.refundMode = refund.mode === 'void' ? 'VOID' : 'REFUND';
    order.refundErrorMessage = null;
    await order.save();

    issue.refund_transaction_id = order.refundTransactionId;
    await issue.save();
    return res.data(
      { outcome: 'REFUND_ISSUED', refundPercentage: decision.percentage, refundAmount: refundableAmount, message: decision.message },
      'Order support request processed successfully'
    );
  } catch (error) {
    if (error?.code === 11000) {
      return res.error(new Error('Help has already been requested for this order.'), 409);
    }
    return next(error);
  }
};

exports.refundPosOrder = async (req, res, next) => {
  try {
    const {
      params: { id },
      body: { reason = 'Customer requested refund' },
      user,
    } = req;

    console.log('[TapToPay Refund Diagnostics] POS refund handler entry', {
      orderId: id,
      userId: user?._id || null,
    });

    const order = await Service.getById(id);
    console.log('[TapToPay Refund Diagnostics] Order lookup completed', {
      orderId: id,
      found: Boolean(order),
      paymentMethod: order?.paymentMethod || null,
      paymentStatus: order?.paymentStatus || null,
      orderStatus: order?.orderStatus || null,
    });

    if (!order) {
      return res.error(new Error('Order not found'), 404);
    }

    if (order.orderSource !== 'VENDOR_POS') {
      return res.error(
        new Error('Only POS orders can be refunded from vendor checkout'),
        409
      );
    }

    const foodTruck = await FoodTruckService.getByData(
      { _id: order.foodTruckId, userId: user._id },
      { singleResult: true }
    );

    if (!foodTruck) {
      return res.error(new Error('Order not found or access denied'), 404);
    }

    if (order.paymentStatus === 'REFUNDED') {
      return res.error(new Error('Order has already been refunded'), 409);
    }

    const completedAt = order.completed_at || order.statusTime?.completedAt;
    const completedDate = completedAt ? new Date(completedAt) : null;
    const completedRefundWindowExpired =
      order.orderStatus === 'COMPLETED' &&
      completedDate &&
      !Number.isNaN(completedDate.getTime()) &&
      Date.now() - completedDate.getTime() > 10 * 60 * 1000;

    if (
      ![
        'PREPARING',
        'READY_FOR_PICKUP',
        'DRIVER_PICKED_UP',
        'DELIVERED',
        'COMPLETED',
      ].includes(order.orderStatus)
    ) {
      return res.error(
        new Error(
          'Order can not be refunded in its current status'
        ),
        409
      );
    }

    if (completedRefundWindowExpired) {
      return res.error(
        new Error('Refunds are only available for 10 minutes after completion'),
        409
      );
    }

    const refundReason = reason || 'Customer requested refund';
    let refundResponse = {
      success: true,
      mode: isCashPaymentMethod(order.paymentMethod) ? 'cash' : null,
      amount: 0,
      message: 'Cash refund recorded',
    };

    if (isGatewayPaymentMethod(order.paymentMethod)) {
      if (!order.transactionId) {
        return res.error(new Error('Order transaction is missing'), 409);
      }

      const refundTransactionId = String(order.transactionId || '');
      const isSandboxTapToPayRefund = refundTransactionId.startsWith(
        'tap_to_pay_sandbox_'
      );

      console.log(
        '[TapToPay Refund Diagnostics] Refund transaction resolved',
        {
          orderId: order._id,
          paymentMethod: order.paymentMethod,
          transactionIdPrefix: refundTransactionId.slice(0, 20),
          transactionIdLength: refundTransactionId.length,
          isSandboxTapToPayRefund,
        }
      );

      const refundAmount = getRefundAmountExcludingTip(order);

      console.log(
        '[TapToPay Refund Diagnostics] Refund amount calculation completed',
        {
          orderId: order._id,
          refundAmount,
          orderTotal: toMoney(order.total || 0),
          excludedTip: toMoney(order.tipsAmount || 0),
        }
      );

      if (refundAmount <= 0) {
        return res.error(
          new Error('Refund amount must be greater than zero'),
          409
        );
      }

      console.log(
        '[TapToPay Refund Diagnostics] Evaluating sandbox Tap to Pay refund bypass',
        {
          orderId: order._id,
          paymentMethod: order.paymentMethod,
          isSandboxTapToPayRefund,
        }
      );

      if (isSandboxTapToPayRefund) {
        console.log(
          '🛠️ [TapToPay Test] Sandbox Tap to Pay refund detected. Bypassing live gateway handshake.'
        );

        refundResponse = {
          success: true,
          status: 'refunded',
          mode: 'sandbox',
          refundTransactionId: `refund_sandbox_${Date.now()}`,
          originalTransactionId: refundTransactionId,
          amount: refundAmount,
          reversedAmount: refundAmount,
          refundableAmount: refundAmount,
          message: 'Sandbox Tap to Pay refund mocked successfully.',
        };
      } else {
        console.log(
          '[TapToPay Refund Diagnostics] Calling live refund gateway',
          {
            orderId: order._id,
            paymentMethod: order.paymentMethod,
            refundAmount,
          }
        );

        refundResponse = await CyberSourceRefundHelper.processRefund({
          transactionId: order.transactionId,
          amount: refundAmount,
          paymentMethod: order.paymentMethod,
        });
      }

      if (!refundResponse.skipLog) {
        await PaymentsLogService.create({
          userId: order.userId,
          orderId: order._id,
          type: 'REFUND',
          mode: refundResponse.env,
          level: refundResponse?.level || null,
          amount: Number(refundAmount),
          requestPayload: {
            orderId: order._id,
            transactionId: order.transactionId,
            amount: refundAmount,
            reason: refundReason,
            excludedTip: toMoney(order.tipsAmount || 0),
          },
          responsePayload: sanitizePaymentLogPayload(refundResponse),
          transactionId: order.transactionId,
          uniqueId: refundResponse?.refundTransactionId || null,
          authCode: refundResponse?.authCode || null,
          response_type: refundResponse.success
            ? refundResponse?.mode === 'void'
              ? 'VOID'
              : 'REFUND'
            : 'REFUND',
          accountNumber: refundResponse.accountNumber || null,
          accountType: refundResponse.accountType || null,
          success: refundResponse.success,
          errorCode: refundResponse.success ? null : refundResponse.code,
          errorMessage: refundResponse.success ? null : refundResponse.message,
        });
      }

      if (!refundResponse.success) {
        order.refundStatus = 'FAILED';
        order.refundErrorMessage = refundResponse.message;
        await order.save();
        return res.error(
          new Error(refundResponse.message || 'Refund/void failed'),
          400
        );
      }
    }

    order.paymentStatus = 'REFUNDED';
    order.refundTransactionId = refundResponse?.refundTransactionId || null;
    order.refundDateTime = new Date();
    order.refundStatus = 'SUCCESS';
    order.refundReason = refundReason;
    order.refundMode = isGatewayPaymentMethod(order.paymentMethod)
      ? refundResponse?.mode === 'void'
        ? 'VOID'
        : 'REFUND'
      : null;
    order.refundErrorMessage = null;
    await order.save();

    try {
      await sendWalkUpRefundSms({
        order,
        amount: getRefundAmountExcludingTip(order),
      });
    } catch (error) {
      console.error('Refund SMS send failed', {
        orderId: order._id?.toString(),
        message: error.message,
      });
    }

    return res.data(
      { order, refund: refundResponse },
      'Order refund processed successfully'
    );
  } catch (err) {
    console.error('[TapToPay Refund Diagnostics] POS refund handler error', {
      orderId: req.params?.id || null,
      message: err.message,
      name: err.name,
    });
    return next(err);
  }
};

/**
 * To list out or find data by id of given collection
 * Support GET request
 *
 * @param req
 * @param res
 * @param next
 * @returns {Promise<*>}
 */
exports.list = async (req, res, next) => {
  try {
    let {
      query: {
        limit = 10,
        page = 1,
        search,
        orderStatus,
        advance,
        orderView: rawOrderView,
      },
      params: { id: _id },
      user,
    } = req;
    if (_id) {
      const { data, total } = await Service.getWithAllDetails(
        1,
        1,
        user,
        '',
        _id
      );
      return res.data(
        { [`${entityName.toLocaleLowerCase()}`]: data[0] },
        `${entityName} item`
      );
    }

    const orderView = rawOrderView
      ? String(rawOrderView).trim().toLowerCase()
      : null;

    if (orderStatus) {
      orderStatus = orderStatus.split(',').map((item) => item.trim());
      if (
        !!orderStatus.find(
          (itm) =>
            ![
              'CANCEL',
              'PLACED',
              'ACCEPTED',
              'REJECTED',
              'PREPARING',
              'READY_FOR_PICKUP',
              'DRIVER_PICKED_UP',
              'DELIVERED',
              'COMPLETED',
            ].includes(itm)
        )
      ) {
        return res.error(new Error('Invalid "orderStatus"'), 409);
      }
    }

    if (orderView && !['active', 'past'].includes(orderView)) {
      return res.error(new Error('Invalid "orderView"'), 409);
    }

    const { data, total } = await Service.getWithAllDetails(
      limit,
      page,
      user,
      search,
      null,
      orderStatus,
      advance,
      orderView
    );

    return res.data(
      {
        [`${entityName.toLocaleLowerCase()}List`]: data,
        total,
        page,
        totalPages: total < limit ? 1 : Math.ceil(total / limit),
      },
      `${entityName} items`
    );
  } catch (e) {
    console.log(e);
    return next(e);
  }
};

/**
 * To add new entry to given collection
 * Support POST request
 *
 * @param req
 * @param res
 * @param next
 * @returns {Promise<*>}
 */
//old one
// exports.add = async (req, res, next) => {
//   try {
//     const {
//       body: {
//         foodTruckId,
//         deliveryTime,
//         deliveryDate,
//         items,
//         paymentMethod,
//         paymentStatus,
//         transactionId = null,
//         authCode = null,
//         invoiceNumber = null,
//         accountNumber = null,
//         accountType = null,
//         locationId,
//         couponId,
//         taxAmount = 0,
//         tipsAmount=0,
//         availabilityId,
//       },
//       user,
//     } = req;

//     const menuIds = {};
//     const foodTruck = await FoodTruckService.getById(foodTruckId);
//     if (!foodTruck) {
//       return res.error(new Error('No food truck found'), 409);
//     }

//     if (availabilityId) {
//       const avl = !!(foodTruck.availability || []).find(
//         (itm) => itm._id.toString() === availabilityId
//       );
//       if (!avl) {
//         return res.error(new Error('Availability mismatch'), 409);
//       }
//     }

//     (
//       await MenuItemService.getWithFoodTruck({
//         userId: foodTruck.userId,
//         _id: {
//           $in: items.map((it) => new mongoose.Types.ObjectId(it.menuItemId)),
//         },
//       })
//     ).forEach((item) => {
//       menuIds[item._id.toString()] = item;
//     });

//     if (items.length !== Object.keys(menuIds).length) {
//       return res.error(new Error('Order items mismatched'), 409);
//     }

//     const menuItems = [];
//     let subTotal = 0;

//     try {
//       items.forEach((item) => {
//         if (menuIds[item.menuItemId]) {
//           if (item.qty < menuIds[item.menuItemId].minQty) {
//             throw `Minimum quantity must be ${menuIds[item.menuItemId].minQty
//             } for the "${menuIds[item.menuItemId].name}"`;
//           }
//           if (item.qty > menuIds[item.menuItemId].maxQty) {
//             throw `Maximum quantity must be ${menuIds[item.menuItemId].maxQty
//             } for the "${menuIds[item.menuItemId].name}"`;
//           }
//           const price = menuIds[item.menuItemId].price;
//           const name = menuIds[item.menuItemId].name;
//           const imgUrls = menuIds[item.menuItemId].imgUrls;
//           const description = menuIds[item.menuItemId].description;
//           const bogoItemsatrray = menuIds[item.menuItemId].bogoItems;
//           const discountType = menuIds[item.menuItemId].discountType;
//           // Clone original data (so we don't mutate the original menu item)
//           let updatedFullMenuItemData = { ...menuIds[item.menuItemId] };
//           const mainSubtotal = price * item.qty;
//           let bogohoSubtotal = 0;
//           // ✅ Only replace bogoItems if discount type is "bogo"
//           if (discountType && discountType === 'BOGO') {
//             updatedFullMenuItemData = {
//               ...menuIds[item.menuItemId],
//               bogoItems: Array.isArray(bogoItemsatrray)
//                 ? bogoItemsatrray.map((bogo) => ({
//                   ...bogo,
//                   qty: item.qty, // update quantity same as parent
//                 }))
//                 : [],
//             };
//           }

//           // ---------- BOGOHO Discount (Buy One Get One Half Off) ----------
//           if (discountType && discountType === 'BOGOHO') {
//             updatedFullMenuItemData = {
//               ...menuIds[item.menuItemId],
//               bogoItems: Array.isArray(bogoItemsatrray)
//                 ? bogoItemsatrray.map((bogo) => {
//                   const halfPrice = bogo.price / 2;
//                   const bogoTotal = halfPrice * item.qty;

//                   // Add BOGOHO price to subtotal
//                   bogohoSubtotal += bogoTotal;

//                   return {
//                     ...bogo,
//                     qty: item.qty,
//                     halfPrice,
//                     total: bogoTotal,
//                   };
//                 })
//                 : [],
//             };
//           }

//           menuItems.push({
//             menuItemId: item.menuItemId,
//             customization: item.customization || null,
//             price: price,
//             name: name,
//             imgUrls: imgUrls,
//             description: description,
//             qty: item.qty,
//             fullMenuItemData: updatedFullMenuItemData,
//             total: price * item.qty,
//           });

//           if (discountType === 'BOGOHO') {
//             subTotal += mainSubtotal + bogohoSubtotal;
//           } else {
//             subTotal += mainSubtotal;
//           }
//           // subTotal += price * item.qty;
//         }
//       });
//     } catch (e) {
//       return res.error(new Error(e.message), 409);
//     }

//     // subTotal += taxAmount || 0;

//     let disAmount = 0;
//     if (couponId) {
//       const coupon = await CouponService.getById(couponId);
//       if (!coupon) {
//         return res.error(new Error('Coupon not found'), 409);
//       }

//       const usageCount = await CouponUsageService.getCount({
//         couponId: coupon._id,
//         deletedAt: null,
//         userId: user._id,
//       });

//       if (coupon.usageLimit === 'ONCE' && usageCount >= 1) {
//         return res.error(
//           new Error('You can use this coupon only one time'),
//           409
//         );
//       }

//       if (coupon.usageLimit === 'ONCE' && usageCount >= 2) {
//         return res.error(
//           new Error('You can use this coupon only two time'),
//           409
//         );
//       }

//       if (coupon.usageLimit === 'MONTHLY' && usageCount >= 1) {
//         return res.error(
//           new Error('You can use this coupon only one time per month'),
//           409
//         );
//       }

//       if (coupon.type === 'FIXED' && coupon.value > subTotal) {
//         return res.error(new Error('You can not apply this coupon'), 409);
//       }

//       disAmount = +Number((coupon.value * subTotal) / 100).toFixed(2);
//     }

//     let total = subTotal + taxAmount + tipsAmount - disAmount;
//     let paymentProcessingFee = 0;
//     const loc = foodTruck.locations.find(
//       (itm) => itm.zipcode && itm._id.toString() === locationId
//     );
//     if (loc) {
//       const tax = await TaxRatesService.getByData(
//         { zip: loc.zipcode },
//         { singleResult: true }
//       );

//       // taxAmount = ((tax?.estimatedCombineRate || 0) * total) / 100;
//       // total += taxAmount || 0 ;

//       paymentProcessingFee = (3.5 * total) / 100;
//       total += paymentProcessingFee;
//     }

//     const counter = await OrderCounterService.updateTheCounter(foodTruck?._id);

//     // Check for free dessert eligibility (one-time per user)
//     let freeDessertAmount = 0;
//     let isFreeDessertEligible = false;

//     const settings = await SettingService.getByData({}, { singleResult: true });
//     if (
//       settings?.isFreeDessertEnabled &&
//       settings?.freeDessertAmount > 0 &&
//       settings?.freeDessertOrderCount > 0
//     ) {
//       // Count user's completed orders and prior redemptions
//       const completedOrders = await Service.getCount({
//         userId: user._id,
//         orderStatus: 'COMPLETED',
//         deletedAt: null,
//       });
//       const appliedRedemptions = await Service.getCount({
//         userId: user._id,
//         freeDessertApplied: true,
//         deletedAt: null,
//       });

//       const threshold = Number(settings.freeDessertOrderCount);
//       const nextOrderNumber = completedOrders + 1;
//       const maxEligibleRedemptions = Math.floor(nextOrderNumber / threshold);

//       // Eligible only on exact multiples of the threshold and
//       // if user hasn't yet used all redemptions unlocked up to this multiple
//       if (
//         nextOrderNumber % threshold === 0 &&
//         appliedRedemptions < maxEligibleRedemptions
//       ) {
//         isFreeDessertEligible = true;
//         freeDessertAmount = settings.freeDessertAmount;

//         // Apply free dessert discount
//         total -= freeDessertAmount;
//         if (total < 0) total = 0; // Ensure total doesn't go negative
//       }
//     }
//     const data = await Service.create({
//       foodTruckId: foodTruck?._id,
//       userId: user._id,
//       locationId,
//       deliveryTime: deliveryTime || null,
//       deliveryDate: deliveryDate || null,
//       couponId,
//       availabilityId,
//       items: menuItems,
//       locationData: loc || null,
//       subTotal: subTotal,
//       discount: disAmount,
//       // totalAfterDiscount: subTotal + taxAmount - disAmount,
//       totalAfterDiscount: subTotal - disAmount,
//       taxAmount,
//       tipsAmount,
//       paymentProcessingFee,
//       total,
//       freeDessertAmount,
//       isFreeDessertEligible,
//       freeDessertApplied: isFreeDessertEligible,
//       orderStatus: 'PLACED',
//       orderNumber: counter.sequenceValue,
//       paymentMethod,
//       paymentStatus,
//       transactionId,
//       authCode,
//       invoiceNumber,
//       accountNumber,
//       accountType,
//       statusTime: {
//         placedAt: new Date().toISOString(),
//         canceledAt: null,
//         acceptedAt: null,
//         rejectedAt: null,
//         preparingAt: null,
//         readyAt: null,
//         completedAt: null,
//       },
//     });

//     if (couponId) {
//       await CouponUsageService.create({ couponId, userId: user._id });
//     }

//     // UPDATE PAYMENT LOG AFTER ORDER CREATION (NON-COD)
//     if (paymentMethod !== 'COD') {
//       try {
//         const paymentLog = await PaymentsLogService.getByData(
//           {
//             transactionId: transactionId,
//             userId: user._id,
//             deletedAt: null,
//           },
//           { singleResult: true }
//         );

//         if (paymentLog) {
//           paymentLog.orderId = data._id;
//           paymentLog.orderPaymentStatus = 'PAID';

//           await paymentLog.save();
//         }
//       } catch (err) {
//         console.error('Payment log update failed:', err);
//       }
//     }

//     try {
//       await CustomNotification.sendNewOrderNotification(
//         { _id: foodTruck.userId },
//         data._id
//       );
//     } catch (e) { }

//     return res.data(
//       { [`${entityName.toLocaleLowerCase()}`]: data },
//       `${entityName} added`
//     );
//   } catch (e) {
//     return next(e);
//   }
// };
exports.add = async (req, res, next) => {
  try {
    const {
      body: {
        foodTruckId,
        deliveryTime,
        deliveryDate,
        items,
        paymentMethod,
        paymentStatus,
        transactionId = null,
        authCode = null,
        invoiceNumber = null,
        accountNumber = null,
        accountType = null,
        tapToPayDeviceId = null,
        tapToPayAttemptId = null,
        locationId,
        couponId,
        taxAmount = 0,
        tax,
        tip,
        tips,
        tipsAmount = 0,
        deliveryFee,
        fulfillmentType = 'PICKUP',
        deliveryAddress = null,
        deliveryLat = null,
        deliveryLong = null,
	        availabilityId,
	        orderSource: incomingOrderSource = 'CUSTOMER_APP',
	        guestCustomer = {},
	        truckUnitId = null,
	      },
      user,
    } = req;
    const orderSource = normalizeWalkUpOrderSource(user, incomingOrderSource);
    const vendorPosOrder = isVendorPosOrder(user, orderSource);
    const initialOrderStatus = vendorPosOrder ? 'PREPARING' : 'PLACED';
    const normalizedPaymentMethod =
      paymentMethod || (vendorPosOrder ? 'CASH' : 'COD');
    const normalizedPaymentStatus =
      paymentStatus ||
      (isCashPaymentMethod(normalizedPaymentMethod) ? 'PENDING' : 'PAID');
    if (['VENDOR', 'EMPLOYEE'].includes(user?.userType) && !vendorPosOrder) {
      return res.error(new Error('Vendor orders must use the POS flow'), 403);
    }
    let normalizedTaxAmount = toMoney(tax ?? taxAmount);
    let normalizedDeliveryFee = normalizeDeliveryFee(fulfillmentType, deliveryFee);
    const normalizedDriverTip = normalizeDriverTip(fulfillmentType, tip, tips);
    const normalizedFoodTruckTip = toMoney(tipsAmount);

    const menuIds = {};
    const foodTruck = await FoodTruckService.getById(foodTruckId);
    if (!foodTruck) {
      return res.error(new Error('No food truck found'), 409);
    }
    const settings = await SettingService.getByData({}, { singleResult: true });
    if (
      vendorPosOrder &&
      !assertPosActorFoodTruckAccess(user, foodTruck, locationId)
    ) {
      return res.error(new Error('Food truck not found or access denied'), 404);
    }
    const vendorTierAtTransaction = vendorPosOrder
      ? await assertVendorPosAccess(foodTruck, normalizedPaymentMethod, user.userType)
      : null;
    if (vendorPosOrder) {
      await assertActiveEmployeeSession(user);
      await touchEmployeeSession(user);
    }

    if (availabilityId) {
      const avl = !!(foodTruck.availability || []).find(
        (itm) => itm._id.toString() === availabilityId
      );
      if (!avl) {
        return res.error(new Error('Availability mismatch'), 409);
      }
    } else if (
      !vendorPosOrder &&
      !isLocationOpenForNormalOrdering(foodTruck, locationId)
    ) {
      return res.error(
        new Error('This location is closed for normal ordering'),
        409
      );
    }

    const orderTruckUnit = resolveOrderTruckUnit({
      foodTruck,
      locationId,
      truckUnitId,
      user,
    });
    if (!orderTruckUnit) {
      return res.error(new Error('Select an active food truck for this order.'), 409);
    }

    let deliveryValidation = null;
    if (fulfillmentType === 'DELIVERY') {
      try {
        deliveryValidation = await validateDeliveryEligibility({
          foodTruck,
          settings,
          locationId,
          truckUnitId,
          user,
          deliveryAddress,
          deliveryLat,
          deliveryLong,
          orderId: null,
          shipdayRequestSent: false,
        });
      } catch (error) {
        if (error.isDeliveryValidationError) {
          return sendDeliveryValidationError(res, error);
        }
        throw error;
      }
    }

    (
      await MenuItemService.getWithFoodTruck({
        userId: foodTruck.userId,
        _id: {
          $in: items.map((it) => new mongoose.Types.ObjectId(it.menuItemId)),
        },
      })
    ).forEach((item) => {
      menuIds[item._id.toString()] = item;
    });

    const requestedMenuItemCount = new Set(
      items.map((item) => String(item.menuItemId))
    ).size;
    if (requestedMenuItemCount !== Object.keys(menuIds).length) {
      return res.error(new Error('Order items mismatched'), 409);
    }
    const unavailableMenuItem = Object.values(menuIds).find(
      (menuItem) =>
        !isMenuTreeAvailableForTruck(menuItem, orderTruckUnit._id, foodTruck)
    );
    if (unavailableMenuItem) {
      return res.error(
        new Error(
          `"${unavailableMenuItem.name}" is not available from the selected food truck.`
        ),
        409
      );
    }

    const menuItems = [];
    let subTotal = 0;

    try {
      items.forEach((item) => {
        if (menuIds[item.menuItemId]) {
          if (item.qty < menuIds[item.menuItemId].minQty) {
            throw `Minimum quantity must be ${
              menuIds[item.menuItemId].minQty
            } for the "${menuIds[item.menuItemId].name}"`;
          }
          if (item.qty > menuIds[item.menuItemId].maxQty) {
            throw `Maximum quantity must be ${
              menuIds[item.menuItemId].maxQty
            } for the "${menuIds[item.menuItemId].name}"`;
          }
          const price = menuIds[item.menuItemId].price;
          const name = menuIds[item.menuItemId].name;
          const imgUrls = menuIds[item.menuItemId].imgUrls;
          const description = menuIds[item.menuItemId].description;
          const bogoItemsatrray = menuIds[item.menuItemId].bogoItems;
          const discountType = menuIds[item.menuItemId].discountType;
          const subItemarray = menuIds[item.menuItemId].subItem;
          const itemType = menuIds[item.menuItemId].itemType;
          const allowCustomize = !!menuIds[item.menuItemId].allowCustomize;
          const hasFlavors = menuIds[item.menuItemId].hasFlavors;
          const flavorsPerOrder = menuIds[item.menuItemId].flavorsPerOrder || 1;
          const selectedFlavors = Array.isArray(item.selectedFlavors)
            ? item.selectedFlavors
            : [];
          const hasToppings = menuIds[item.menuItemId].hasToppings;
          const toppingsPerOrder =
            menuIds[item.menuItemId].toppingsPerOrder || 1;
          const selectedToppings = Array.isArray(item.selectedToppings)
            ? item.selectedToppings
            : [];
          const selectedDiscountFlavors = Array.isArray(
            item.selectedDiscountFlavors
          )
            ? item.selectedDiscountFlavors
            : [];
          const selectedDiscountToppings = Array.isArray(
            item.selectedDiscountToppings
          )
            ? item.selectedDiscountToppings
            : [];
          const discountSourceItem = getDiscountSourceItem(
            menuIds[item.menuItemId]
          );
          const selectedDiscountCustomization =
            discountSourceItem?.allowCustomize
              ? item.selectedDiscountCustomization || null
              : null;
          const selectedDiscountComboSides =
            discountSourceItem?.itemType === 'COMBO'
              ? validateComboSideSelections({
                  menuItem: discountSourceItem,
                  selectedComboSides: item.selectedDiscountComboSides,
                  itemName: discountSourceItem?.name || name,
                })
              : [];
          const selectedComboSides =
            itemType === 'COMBO'
              ? validateComboSideSelections({
                  menuItem: menuIds[item.menuItemId],
                  selectedComboSides: item.selectedComboSides,
                  itemName: name,
                })
              : [];
          let selectedOptionsCost = 0;
          let selectedDiscountOptionsCost = 0;
          selectedOptionsCost += getComboSideSelectionCost(
            menuIds[item.menuItemId],
            selectedComboSides
          );
          selectedDiscountOptionsCost += getComboSideSelectionCost(
            discountSourceItem,
            selectedDiscountComboSides
          );

          if (hasFlavors) {
            selectedOptionsCost += validateSelectionsAndGetCost({
              menuItem: menuIds[item.menuItemId],
              selectedOptions: selectedFlavors,
              type: 'flavor',
              requiredCount: flavorsPerOrder,
              itemName: name,
            });
          }

          if (discountSourceItem?.hasFlavors) {
            selectedDiscountOptionsCost += validateSelectionsAndGetCost({
              menuItem: discountSourceItem,
              selectedOptions: selectedDiscountFlavors,
              type: 'flavor',
              requiredCount: discountSourceItem.flavorsPerOrder || 1,
              itemName: discountSourceItem?.name || name,
            });
          }

          if (hasToppings) {
            selectedOptionsCost += validateSelectionsAndGetCost({
              menuItem: menuIds[item.menuItemId],
              selectedOptions: selectedToppings,
              type: 'topping',
              requiredCount: toppingsPerOrder,
              itemName: name,
            });
          }

          if (discountSourceItem?.hasToppings) {
            selectedDiscountOptionsCost += validateSelectionsAndGetCost({
              menuItem: discountSourceItem,
              selectedOptions: selectedDiscountToppings,
              type: 'topping',
              requiredCount: discountSourceItem.toppingsPerOrder || 1,
              itemName: discountSourceItem?.name || name,
            });
          }

          // Handle combo items
          let comboItemsWithDetails = [];
          let comboSubtotal = 0;
          if (itemType === 'COMBO') {
            comboItemsWithDetails = buildValidatedComboItems({
              parentMenuItem: menuIds[item.menuItemId],
              comboItems: item.comboItems || [],
              itemName: name,
            });
            comboSubtotal = comboItemsWithDetails.reduce(
              (sum, comboItem) => sum + (Number(comboItem.total) || 0),
              0
            );
          }

          // Clone original data (so we don't mutate the original menu item)
          let updatedFullMenuItemData = { ...menuIds[item.menuItemId] };
          const unitPrice = price + selectedOptionsCost;
          const mainSubtotal = unitPrice * item.qty;
          let itemTotal = mainSubtotal;
          const discountRules = menuIds[item.menuItemId].discountRules;

          // Add combo items to fullMenuItemData
          if (itemType === 'COMBO' && comboItemsWithDetails.length > 0) {
            updatedFullMenuItemData.comboItems = comboItemsWithDetails;
          }
          const selectedDiscountSubItems =
            discountSourceItem?.itemType === 'COMBO'
              ? buildValidatedComboItems({
                  parentMenuItem: discountSourceItem,
                  comboItems: item.selectedDiscountSubItems || [],
                  itemName: discountSourceItem?.name || name,
                })
              : [];
          selectedDiscountOptionsCost += selectedDiscountSubItems.reduce(
            (sum, comboItem) =>
              sum +
              (Number(comboItem.total) || 0) /
                Math.max(1, Number(comboItem.qty) || 1),
            0
          );
          if (selectedDiscountSubItems.length > 0) {
            updatedFullMenuItemData.selectedDiscountSubItems =
              selectedDiscountSubItems;
          }

          // ✅ Only replace bogoItems if discount type is "bogo"
          if (discountRules && discountRules.discount > 0) {
            const rewardBasePrice = Number(
              discountSourceItem?.price ?? price
            ) || 0;
            const bogoPricing = calculateRuleBasedBogoPricing({
              primaryUnitPrice: unitPrice,
              quantity: item.qty,
              rewardBasePrice,
              rewardOptionsCost: selectedDiscountOptionsCost,
              discountRules,
            });
            const rewardItems = bogoPricing.rewardQuantity;
            const rewardLinePrice = bogoPricing.rewardUnitPrice;
            const discountVal = Number(discountRules.discount) || 0;

            itemTotal = bogoPricing.totalBeforeRounding;
            updatedFullMenuItemData.bogoItems = (
              Array.isArray(bogoItemsatrray) && bogoItemsatrray.length
                ? bogoItemsatrray
                : [{ itemId: item.menuItemId, isSameItem: true }]
            ).map((bogo) => ({
                ...bogo,
                itemId: bogo.isSameItem ? item.menuItemId : bogo.itemId,
                name: bogo.isSameItem ? name : bogo.name,
                price: rewardLinePrice,
                qty: rewardItems,
                discountVal: discountVal,
                allowCustomize: discountSourceItem?.allowCustomize,
                hasFlavors: discountSourceItem?.hasFlavors,
                hasToppings: discountSourceItem?.hasToppings,
                itemType: discountSourceItem?.itemType,
                comboSideOptions: discountSourceItem?.comboSideOptions,
                comboSidesPerOrder: discountSourceItem?.comboSidesPerOrder,
              }));
          } else {
            if (discountType && discountType === 'BOGO') {
              updatedFullMenuItemData = {
                ...updatedFullMenuItemData,
                bogoItems: Array.isArray(bogoItemsatrray)
                  ? bogoItemsatrray.map((bogo) => ({
                      ...bogo,
                      price: bogo.isSameItem
                        ? selectedDiscountOptionsCost
                        : bogo.price,
                      qty: item.qty,
                    }))
                  : [],
              };
              itemTotal = mainSubtotal + selectedDiscountOptionsCost * item.qty;
            }

            if (discountType && discountType === 'BOGOHO') {
              updatedFullMenuItemData = {
                ...updatedFullMenuItemData,
                bogoItems: Array.isArray(bogoItemsatrray)
                  ? bogoItemsatrray.map((bogo) => {
                      const halfPrice = bogo.price / 2;
                      const bogoTotal = 0;

                      return {
                        ...bogo,
                        qty: item.qty,
                        halfPrice,
                        total: bogoTotal,
                      };
                    })
                  : [],
              };
              itemTotal =
                mainSubtotal +
                ((Number(discountSourceItem?.price ?? price) || 0) * 0.5 +
                  selectedDiscountOptionsCost) *
                  item.qty;
            }
          }

          itemTotal = roundCurrency(itemTotal + comboSubtotal);

          menuItems.push({
            menuItemId: item.menuItemId,
            customization: allowCustomize ? item.customization || null : null,
            selectedFlavors: hasFlavors ? selectedFlavors : [],
            selectedToppings: hasToppings ? selectedToppings : [],
            selectedDiscountFlavors: discountSourceItem?.hasFlavors
              ? selectedDiscountFlavors
              : [],
            selectedDiscountToppings: discountSourceItem?.hasToppings
              ? selectedDiscountToppings
              : [],
            selectedDiscountCustomization,
            selectedDiscountComboSides,
            selectedDiscountSubItems,
            selectedComboSides,
            optionsTotal: selectedOptionsCost,
            price: unitPrice,
            name: name,
            imgUrls: imgUrls,
            description: description,
            qty: item.qty,
            discountType: discountType || null,
            comboItems: comboItemsWithDetails,
            comboSubtotal: comboSubtotal,
            fullMenuItemData: updatedFullMenuItemData,
            total: itemTotal,
          });

          subTotal += itemTotal;

          // Add combo items subtotal
          // subTotal += comboSubtotal;
        }
      });
    } catch (e) {
      return res.error(new Error(e.message), 409);
    }

    // subTotal += taxAmount || 0;

    let disAmount = 0;
    if (couponId) {
      const coupon = await CouponService.getById(couponId);
      if (!coupon) {
        return res.error(new Error('Coupon not found'), 409);
      }

      const now = new Date();
      if (
        !coupon.isActive ||
        coupon.status === 'ARCHIVED' ||
        (coupon.validFrom && new Date(coupon.validFrom) > now) ||
        (coupon.validTill && new Date(coupon.validTill) < now)
      ) {
        return res.error(new Error('Invalid or expired coupon'), 409);
      }

      const usageCount = await CouponUsageService.getCount({
        couponId: coupon._id,
        deletedAt: null,
        userId: user._id,
      });

      if (coupon.usageLimit === 'ONCE' && usageCount >= 1) {
        return res.error(
          new Error('You can use this coupon only one time'),
          409
        );
      }

      if (coupon.usageLimit === 'ONCE' && usageCount >= 2) {
        return res.error(
          new Error('You can use this coupon only two time'),
          409
        );
      }

      if (coupon.usageLimit === 'MONTHLY' && usageCount >= 1) {
        return res.error(
          new Error('You can use this coupon only one time per month'),
          409
        );
      }

      if (coupon.type === 'FIXED' && coupon.value > subTotal) {
        return res.error(new Error('You can not apply this coupon'), 409);
      }

      if (coupon.type === 'PERCENTAGE') {
        disAmount = +Number((coupon.value * subTotal) / 100).toFixed(2);
        if (coupon.maxDiscount > 0) {
          disAmount = Math.min(disAmount, coupon.maxDiscount);
        }
      } else {
        disAmount = Math.min(Number(coupon.value) || 0, subTotal);
      }
    }

    const taxableFoodAmount = Math.max(0, subTotal - disAmount);
    const customerFeeTier = getCustomerFeeTier(taxableFoodAmount);
    normalizedDeliveryFee = normalizeDeliveryFee(
      fulfillmentType,
      deliveryFee,
      taxableFoodAmount
    );
    let paymentProcessingFee = calculatePlatformServiceFee({
      subtotalAfterDiscount: taxableFoodAmount,
      foodTruckTip: normalizedFoodTruckTip,
      applyFee: isGatewayPaymentMethod(normalizedPaymentMethod),
      includeTip: vendorPosOrder && normalizedPaymentMethod === 'TAP_TO_PAY',
      serviceFeeRate: vendorPosOrder
        ? DEFAULT_PLATFORM_SERVICE_FEE_RATE
        : customerFeeTier.serviceFeeRate,
    });
    const avalaraEstimate = await calculateAvalaraOrderTax({
      foodTruck,
      locationId,
      fulfillmentType,
      deliveryAddress,
      deliveryLat,
      deliveryLong,
      foodAmount: taxableFoodAmount,
      deliveryFee: normalizedDeliveryFee,
      serviceFee: paymentProcessingFee,
      type: 'SalesOrder',
      commit: false,
      customerCode: user?._id?.toString(),
    });
    if (avalaraEstimate.result?.success) {
      normalizedTaxAmount = toMoney(avalaraEstimate.result.totalTax);
    }

    let total =
      subTotal -
      disAmount +
      normalizedDeliveryFee +
      paymentProcessingFee +
      normalizedTaxAmount +
      normalizedDriverTip;
    const loc = avalaraEstimate.loc;
    total = roundCurrency(total + normalizedFoodTruckTip);

    let tapToPayAttempt = null;
    let verifiedTapToPayTransaction = null;
    let verifiedTapToPayTerminal = null;
    if (vendorPosOrder && normalizedPaymentMethod === 'TAP_TO_PAY') {
      tapToPayAttempt = await TapToPayPaymentAttemptModel.findOne({
        _id: tapToPayAttemptId,
        food_truck_id: foodTruck._id,
        ...getTapToPayAttemptActorFilter(user),
        status: { $in: ['PREPARED', 'PROCESSING', 'REVIEW_REQUIRED'] },
      });
      if (!tapToPayAttempt) {
        return res.error(new Error('A valid Tap to Pay attempt is required.'), 409);
      }
      if (
        toCents(tapToPayAttempt.amount) !== toCents(total) ||
        tapToPayAttempt.currency !== 'USD'
      ) {
        return res.error(
          new Error('Tap to Pay attempt amount does not match this order.'),
          409
        );
      }
      const claimedAttempt = await TapToPayPaymentAttemptModel.findOneAndUpdate(
        {
          _id: tapToPayAttempt._id,
          status: tapToPayAttempt.status,
        },
        {
          $set: {
            status: 'FINALIZING',
            next_reconciliation_at: new Date(
              Date.now() + TAP_TO_PAY_RECONCILIATION_DELAY_MS
            ),
          },
        },
        { new: true }
      );
      if (!claimedAttempt) {
        return res.error(
          new Error('Tap to Pay attempt is already being resolved.'),
          409
        );
      }
      tapToPayAttempt = claimedAttempt;
    }

    const counter = tapToPayAttempt
      ? { sequenceValue: tapToPayAttempt.order_number }
      : await OrderCounterService.updateTheCounter(foodTruck?._id);

    // Check for free dessert eligibility (one-time per user)
    let freeDessertAmount = 0;
    let isFreeDessertEligible = false;

    if (
      !vendorPosOrder &&
      settings?.isFreeDessertEnabled &&
      settings?.freeDessertAmount > 0 &&
      settings?.freeDessertOrderCount > 0
    ) {
      // Count user's completed orders and prior redemptions
      const completedOrders = await Service.getCount({
        userId: user._id,
        orderStatus: { $in: ['DELIVERED', 'COMPLETED'] },
        deletedAt: null,
      });
      const appliedRedemptions = await Service.getCount({
        userId: user._id,
        freeDessertApplied: true,
        deletedAt: null,
      });

      const threshold = Number(settings.freeDessertOrderCount);
      const nextOrderNumber = completedOrders + 1;
      const maxEligibleRedemptions = Math.floor(nextOrderNumber / threshold);

      // Eligible only on exact multiples of the threshold and
      // if user hasn't yet used all redemptions unlocked up to this multiple
      if (
        nextOrderNumber % threshold === 0 &&
        appliedRedemptions < maxEligibleRedemptions
      ) {
        isFreeDessertEligible = true;
        freeDessertAmount = settings.freeDessertAmount;

        // Apply free dessert discount
        total -= freeDessertAmount;
        if (total < 0) total = 0; // Ensure total doesn't go negative
      }
    }
    if (vendorPosOrder && normalizedPaymentMethod === 'TAP_TO_PAY') {
      const nativeTransactionId = String(transactionId || '').trim();
      if (!nativeTransactionId) {
        return res.error(
          new Error('A verified Tap to Pay transaction is required.'),
          400
        );
      }

      const existingPaidOrder = await OrderModel.findOne({
        transactionId: nativeTransactionId,
        paymentStatus: 'PAID',
        deletedAt: null,
      })
        .select('_id orderNumber')
        .lean();
      if (existingPaidOrder) {
        return res.error(
          new Error('This Tap to Pay transaction has already been used.'),
          409
        );
      }

      try {
        verifiedTapToPayTransaction = await CyberSourcePaymentHelper.verifyTransaction({
          transactionId: nativeTransactionId,
          expectedAmount: total,
          expectedCurrency: 'USD',
          expectedReference: tapToPayAttempt.reference,
        });
      } catch (verificationError) {
        await TapToPayPaymentAttemptModel.updateOne(
          { _id: tapToPayAttempt._id, status: 'FINALIZING' },
          {
            $set: {
              status: 'PROCESSING',
              next_reconciliation_at: new Date(
                Date.now() + TAP_TO_PAY_RECONCILIATION_DELAY_MS
              ),
            },
          }
        );
        console.error('Walk-up Tap to Pay verification failed', {
          code: verificationError.code,
        });
        // Diagnostic only: compare the identifier sent by the app with the
        // search results without logging either identifier or changing the
        // outcome of verification. Search indexing can lag behind a charge.
        void CyberSourcePaymentHelper.searchTransactionsByReference(tapToPayAttempt.reference)
          .then((matches) => {
            console.info('Walk-up Tap to Pay reference diagnostic', {
              orderNumber: tapToPayAttempt.order_number,
              matchCount: matches.length,
              identifierMatchesSearch: matches.some((item) => item.id === nativeTransactionId),
              amountMatchesSearch: matches.some((item) =>
                Math.round(item.amount * 100) === Math.round(Number(total) * 100)
              ),
              statuses: matches.map((item) => item.status || 'EMPTY'),
            });
          })
          .catch((error) => {
            console.info('Walk-up Tap to Pay reference diagnostic unavailable', {
              orderNumber: tapToPayAttempt.order_number,
              status: error?.status || error?.statusCode || null,
              code: error?.code || null,
            });
          });
        return res.error(
          new Error('Tap to Pay could not be verified with the payment processor.'),
          502
        );
      }

      const normalizedDeviceId = String(tapToPayDeviceId || '').trim();
      if (normalizedDeviceId) {
        try {
          verifiedTapToPayTerminal = await TapToPayTerminalModel.findOne({
            food_truck_id: foodTruck._id,
            device_id: normalizedDeviceId,
            status: 'ACTIVE',
          })
            .select('_id device_id')
            .lean();
        } catch (terminalLookupError) {
          // A reconciliation snapshot must never reject a verified payment.
          console.warn('Tap to Pay terminal snapshot lookup failed', {
            code: terminalLookupError?.code || null,
          });
        }
      }
    }

    const data = await Service.create({
      foodTruckId: foodTruck?._id,
      userId:
        vendorPosOrder && user.userType === 'EMPLOYEE'
          ? user.vendor_user_id
          : user._id,
      createdByUserId:
        vendorPosOrder && user.userType === 'VENDOR' ? user._id : null,
      createdByEmployeeInternalId:
        vendorPosOrder && user.userType === 'EMPLOYEE'
          ? user.employee_internal_id
          : null,
	      ...buildWalkUpAuditFields({
	        user,
	        foodTruck,
	        locationId,
	        truckUnitId,
	        orderSource,
        paymentMethod: normalizedPaymentMethod,
	        plan: vendorTierAtTransaction,
	      }),
      truck_unit_id: orderTruckUnit?._id || null,
      truck_unit_name: orderTruckUnit?.name || null,
      truck_unit_phone: orderTruckUnit?.phone || null,
      orderSource,
      guestCustomer: vendorPosOrder
        ? { phone: guestCustomer?.phone || null }
        : undefined,
      locationId,
      deliveryTime: deliveryTime || null,
      deliveryDate: deliveryDate || null,
      fulfillmentType,
      deliveryAddress:
        fulfillmentType === 'DELIVERY' ? deliveryAddress || null : null,
      deliveryLat: fulfillmentType === 'DELIVERY' ? deliveryLat || null : null,
      deliveryLong:
        fulfillmentType === 'DELIVERY' ? deliveryLong || null : null,
      deliveryDistanceMiles: deliveryValidation?.calculatedMiles || null,
      deliveryRadiusMiles: deliveryValidation?.maximumMiles || null,
      deliveryValidation: deliveryValidation
        ? {
            eligible: deliveryValidation.eligible,
            calculatedMiles: deliveryValidation.calculatedMiles,
            maximumMiles: deliveryValidation.maximumMiles,
            pickupAddressSource: deliveryValidation.pickup?.source,
            pickupAddress: deliveryValidation.pickup?.address,
            pickupLatitude: deliveryValidation.pickup?.latitude,
            pickupLongitude: deliveryValidation.pickup?.longitude,
            businessHours: deliveryValidation.businessHours,
          }
        : null,
      couponId,
      availabilityId,
      items: menuItems,
      locationData: loc || null,
      subTotal: subTotal,
      subtotal: subTotal,
      discount: disAmount,
      // totalAfterDiscount: subTotal + taxAmount - disAmount,
      totalAfterDiscount: subTotal - disAmount,
      taxAmount: normalizedTaxAmount,
      tax: normalizedTaxAmount,
      deliveryFee: normalizedDeliveryFee,
      tip: normalizedDriverTip,
      tips: normalizedDriverTip,
      tipsAmount: normalizedFoodTruckTip,
      paymentProcessingFee,
      totalOrderCost: total,
      total,
      avalaraTaxAmount: avalaraEstimate.result?.success
        ? normalizedTaxAmount
        : undefined,
      avalaraEstimateStatus: avalaraEstimate.result?.success
        ? 'SUCCESS'
        : 'FAILED',
      avalaraEstimateError: avalaraEstimate.result?.success
        ? null
        : {
            message:
              avalaraEstimate.result?.message || 'Avalara estimate failed',
          },
      avalaraEstimateResponse: avalaraEstimate.result?.data || null,
      freeDessertAmount,
      isFreeDessertEligible,
      freeDessertApplied: isFreeDessertEligible,
      orderStatus: initialOrderStatus,
      status: initialOrderStatus,
      orderNumber: counter.sequenceValue,
      paymentMethod: normalizedPaymentMethod,
      paymentStatus: normalizedPaymentStatus,
      transactionId,
      authCode: verifiedTapToPayTransaction?.authCode || authCode,
      invoiceNumber,
      accountNumber,
      accountType,
      cybersourceNetworkTransactionId:
        verifiedTapToPayTransaction?.networkTransactionId || null,
      cybersourceTerminalId: verifiedTapToPayTransaction?.terminalId || null,
      tapToPayDeviceId: verifiedTapToPayTerminal?.device_id || null,
      tapToPayTerminalRecordId: verifiedTapToPayTerminal?._id || null,
      statusTime: buildInitialStatusTime(initialOrderStatus),
    });

    if (tapToPayAttempt) {
      try {
        await TapToPayPaymentAttemptModel.updateOne(
          {
            _id: tapToPayAttempt._id,
            status: { $in: ['FINALIZING', 'REVIEW_REQUIRED'] },
          },
          {
            $set: {
              status: 'COMPLETED',
              completed_at: new Date(),
              next_reconciliation_at: null,
              transaction_id: transactionId,
            },
          }
        );
      } catch (attemptCompletionError) {
        console.error('Tap to Pay attempt completion update failed', {
          attemptId: String(tapToPayAttempt._id),
          orderNumber: tapToPayAttempt.order_number,
          message: attemptCompletionError.message,
        });
      }
    }

    if (!vendorPosOrder && normalizedPaymentStatus === 'PAID') {
      try {
        const avalaraInvoice = await calculateAvalaraOrderTax({
          foodTruck,
          locationId,
          fulfillmentType,
          deliveryAddress,
          deliveryLat,
          deliveryLong,
          foodAmount: taxableFoodAmount,
          deliveryFee: normalizedDeliveryFee,
          serviceFee: paymentProcessingFee,
          type: 'SalesInvoice',
          commit: true,
          code: `RTC-ORDER-${data._id}`,
          customerCode: user?._id?.toString(),
          purchaseOrderNo: data.orderNumber
            ? `RTC-${data.orderNumber}`
            : undefined,
        });

        data.avalaraTransactionCode =
          avalaraInvoice.result?.payload?.code || null;
        data.avalaraTransactionId = avalaraInvoice.result?.data?.id || null;
        data.avalaraTaxAmount = avalaraInvoice.result?.success
          ? toMoney(avalaraInvoice.result.totalTax)
          : data.avalaraTaxAmount;
        data.avalaraCommitStatus = avalaraInvoice.result?.success
          ? 'SUCCESS'
          : 'FAILED';
        data.avalaraCommittedAt = avalaraInvoice.result?.success
          ? new Date()
          : null;
        data.avalaraError = avalaraInvoice.result?.success
          ? null
          : {
              message:
                avalaraInvoice.result?.message || 'Avalara invoice failed',
            };
        data.avalaraResponse = avalaraInvoice.result?.data || null;
        await data.save();
      } catch (err) {
        data.avalaraCommitStatus = 'FAILED';
        data.avalaraError = {
          message: err.message || 'Avalara invoice commit failed',
        };
        await data.save();
      }
    }

    if (couponId) {
      await CouponUsageService.create({ couponId, userId: user._id });
    }

    // UPDATE PAYMENT LOG AFTER ORDER CREATION (GATEWAY PAYMENTS ONLY)
    if (isGatewayPaymentMethod(normalizedPaymentMethod)) {
      try {
        const paymentLog = await PaymentsLogService.getByData(
          {
            transactionId: transactionId,
            userId: user._id,
            deletedAt: null,
          },
          { singleResult: true }
        );

        if (paymentLog) {
          paymentLog.orderId = data._id;
          paymentLog.orderPaymentStatus = 'PAID';

          await paymentLog.save();
        }
      } catch (err) {
        console.error('Payment log update failed:', err);
      }
    }

    try {
      if (!vendorPosOrder) {
        await CustomNotification.sendNewOrderNotification(
          { _id: foodTruck.userId },
          data._id
        );
      }
    } catch (e) {}

    if (vendorPosOrder && normalizedPaymentMethod === 'TAP_TO_PAY') {
      try {
        const receiptSmsResult = await sendWalkUpTapToPayReceiptSms({
          order: data,
          foodTruck,
        });
        if (receiptSmsResult?.skipped) {
          console.log('Walk-up Tap to Pay receipt SMS skipped', {
            orderId: data._id?.toString(),
            orderNumber: data.orderNumber,
            reason: receiptSmsResult.reason,
            hasGuestPhone: !!data.guestCustomer?.phone,
          });
        }
      } catch (receiptSmsError) {
        console.error('Walk-up Tap to Pay receipt SMS failed', {
          orderId: data._id?.toString(),
          orderNumber: data.orderNumber,
          message: receiptSmsError.message,
        });
      }
    }

    return res.data(
      { [`${entityName.toLocaleLowerCase()}`]: data },
      `${entityName} added`
    );
  } catch (e) {
    return next(e);
  }
};

/**
 * To add new entry to given collection
 * Support POST request
 *
 * @param req
 * @param res
 * @param next
 * @returns {Promise<*>}
 */
exports.update = async (req, res, next) => {
  try {
    const {
      body: { orderStatus, pickupTime, cancelReason, paymentStatus },
      params: { id },
      user,
    } = req;

    const statusSort = {
      PLACED: 1,
      CANCEL: 2,
      REJECTED: 3,
      ACCEPTED: 4,
      PREPARING: 5,
      READY_FOR_PICKUP: 6,
      DRIVER_PICKED_UP: 7,
      DELIVERED: 8,
      COMPLETED: 9,
    };
    const vendorRejectCleanupStatuses = [
      'ACCEPTED',
      'PREPARING',
      'READY_FOR_PICKUP',
    ];
    const staleVendorCleanupStatuses = [
      'PLACED',
      'ACCEPTED',
      'PREPARING',
      'READY_FOR_PICKUP',
    ];
    const STALE_VENDOR_ORDER_CLEANUP_MS = 24 * 60 * 60 * 1000;

    const statusTimeKey = {
      PLACED: 'placedAt',
      CANCEL: 'canceledAt',
      REJECTED: 'rejectedAt',
      ACCEPTED: 'acceptedAt',
      PREPARING: 'preparingAt',
      READY_FOR_PICKUP: 'readyAt',
      DRIVER_PICKED_UP: 'driverPickedUpAt',
      DELIVERED: 'deliveredAt',
      COMPLETED: 'completedAt',
    };

    const item = await Service.getById(id);
    if (!item) {
      return res.error(new Error('No Order found'), 409);
    }
    const previousOrderStatus = item.orderStatus;
    if (['VENDOR', 'EMPLOYEE'].includes(user.userType)) {
      const foodTruck = await FoodTruckService.getByData(
        user.userType === 'EMPLOYEE'
          ? { _id: item.foodTruckId, userId: user.vendor_user_id }
          : { _id: item.foodTruckId, userId: user._id },
        { singleResult: true }
      );

      if (
        !foodTruck ||
        (user.userType === 'EMPLOYEE' &&
          !employeeCanAccessOrder({ user, order: item }))
      ) {
        return res.error(new Error('Order not found or access denied'), 404);
      }
    }

    if (
      orderStatus &&
      (item.paymentStatus === 'REFUNDED' || item.refundStatus === 'SUCCESS')
    ) {
      return res.error(
        new Error('Refunded orders can not be advanced to another status'),
        409
      );
    }

    if (paymentStatus) {
      if (
        !(
          item.orderSource === 'VENDOR_POS' &&
          isCashPaymentMethod(item.paymentMethod) &&
          ['VENDOR', 'EMPLOYEE'].includes(user.userType)
        )
      ) {
        return res.error(
          new Error('Payment status can not be updated for this order'),
          409
        );
      }

      item.paymentStatus = paymentStatus;
    }

    if (user.userType === 'EMPLOYEE' && orderStatus) {
      await assertActiveEmployeeSession(user);
      assertEmployeeCanUpdateOrder({ user, order: item, orderStatus });
    }

    if (
      orderStatus &&
      orderStatus !== 'CANCEL' &&
      user.userType === 'CUSTOMER'
    ) {
      return res.error(
        new Error(`You can not update status to '${orderStatus}'`),
        409
      );
    }

    if (item.orderStatus === 'REJECTED') {
      return res.error(new Error(`This order is rejected by the vendor.`), 409);
    }

    const isVendorRejectCleanup =
      orderStatus === 'REJECTED' &&
      user.userType === 'VENDOR' &&
      vendorRejectCleanupStatuses.includes(item.orderStatus);
    const isStaleVendorOrderCleanup =
      user.userType === 'VENDOR' &&
      ['REJECTED', 'COMPLETED'].includes(orderStatus) &&
      staleVendorCleanupStatuses.includes(item.orderStatus) &&
      item.createdAt &&
      Date.now() - new Date(item.createdAt).getTime() >=
        STALE_VENDOR_ORDER_CLEANUP_MS;

    if (
      orderStatus &&
      !isVendorRejectCleanup &&
      statusSort[orderStatus] < statusSort[item.orderStatus]
    ) {
      return res.error(
        new Error(
          `Can not update status to "${orderStatus}" while it is "${item.orderStatus}"`
        ),
        409
      );
    }

    if (orderStatus) {
      item.orderStatus = orderStatus;
      item.status = orderStatus;
      item.statusTime = item.statusTime || {
        placedAt: item.createdAt,
        canceledAt: null,
        acceptedAt: null,
        rejectedAt: null,
        preparingAt: null,
        readyAt: null,
        driverPickedUpAt: null,
        deliveredAt: null,
        completedAt: null,
      };

      if (item.orderStatus === 'CANCEL') {
        item.cancelReason = cancelReason;
      }

      if (orderStatus === 'PREPARING' && !item.statusTime.acceptedAt) {
        item.statusTime.acceptedAt = new Date().toISOString();
      }

      item.statusTime[statusTimeKey[orderStatus]] = new Date().toISOString();

      // Process refund/void for paid gateway CANCEL/REJECTED orders before saving the status change.
      if (
        (orderStatus === 'CANCEL' || orderStatus === 'REJECTED') &&
        isGatewayPaymentMethod(item.paymentMethod) &&
        item.paymentStatus === 'PAID'
      ) {
        if (!item.transactionId) {
          if (isStaleVendorOrderCleanup) {
            item.refundStatus = 'FAILED';
            item.refundReason = 'Stale order cleanup';
            item.refundErrorMessage =
              'No payment transaction was available for automatic refund.';
          } else {
            return res.error(
              new Error(
                'Can not update this order status because no payment transaction is available to refund'
              ),
              409
            );
          }
        } else {
          try {
            const refundResp = await CyberSourceRefundHelper.processRefund({
              transactionId: item.transactionId,
              amount: item.total,
              paymentMethod: item.paymentMethod,
            });

            // Log refund attempt if not skipLog
            if (!refundResp.skipLog) {
              await PaymentsLogService.create({
                userId: item.userId,
                orderId: item._id,
                type: 'REFUND',
                mode: refundResp.env,
                level: refundResp?.level || null,
                amount: Number(item.total),
                requestPayload: {
                  orderId: item._id,
                  transactionId: item.transactionId,
                  amount: item.total,
                  reason: orderStatus,
                },
                responsePayload: sanitizePaymentLogPayload(refundResp),
                transactionId: item.transactionId,
                uniqueId: refundResp?.refundTransactionId || null,
                authCode: refundResp?.authCode || null,
                response_type: refundResp.success
                  ? refundResp?.mode === 'void'
                    ? 'VOID'
                    : 'REFUND'
                  : 'REFUND',
                accountNumber: refundResp.accountNumber || null,
                accountType: refundResp.accountType || null,
                success: refundResp.success,
                errorCode: refundResp.success ? null : refundResp.code,
                errorMessage: refundResp.success ? null : refundResp.message,
              });
            }

            // Update order with refund details
            if (refundResp.success) {
              item.paymentStatus = 'REFUNDED';
              item.refundTransactionId = refundResp?.refundTransactionId;
              item.refundDateTime = new Date();
              item.refundStatus = 'SUCCESS';
              item.refundReason =
                orderStatus === 'CANCEL' ? 'Order cancelled' : 'Order rejected';
              item.refundMode = refundResp?.mode === 'void' ? 'VOID' : 'REFUND';

              // Update original payment log
              try {
                const paymentLog = await PaymentsLogService.getByData(
                  {
                    transactionId: item.transactionId,
                    orderId: item._id,
                    type: 'CHECKOUT',
                    deletedAt: null,
                  },
                  { singleResult: true }
                );
                if (paymentLog) {
                  paymentLog.orderPaymentStatus = 'REFUNDED';
                  await paymentLog.save();
                }
              } catch (err) {
                console.error('Payment log update failed:', err);
              }
            } else {
              return res.error(
                new Error(refundResp.message || 'Refund/void failed'),
                400
              );
            }
          } catch (refundError) {
            return res.error(
              new Error(refundError.message || 'Refund processing failed'),
              400
            );
          }
        }
      }
    }

    if (orderStatus === 'PREPARING' && pickupTime) {
      item.pickupTime = pickupTime;
    }

    // Update payment status to PAID for cash orders when completed
    if (
      orderStatus === 'COMPLETED' &&
      isCashPaymentMethod(item.paymentMethod)
    ) {
      item.paymentStatus = 'PAID';
    }

    if (orderStatus === 'COMPLETED' && !item.completed_at) {
      item.completed_at = new Date();
    }

    if (user.userType === 'EMPLOYEE' && (orderStatus || paymentStatus)) {
      await touchEmployeeSession(user);
    }

    if (
      orderStatus === 'ACCEPTED' &&
      previousOrderStatus !== 'ACCEPTED' &&
      shouldCreateShipdayDelivery(item)
    ) {
      const shipdayClaimed = await claimShipdayDeliveryCreation(item);
      if (shipdayClaimed) {
        item.shipdayCreationStartedAt = new Date();
        item.shipdayCreationStatus = 'PENDING';
        const foodTruck = await FoodTruckService.getById(item.foodTruckId);
        try {
          const shipdayResponse = await createShipdayDeliveryForAcceptedOrder(
            item,
            foodTruck
          );

          if (shipdayResponse) {
            item.shipdayOrderCreatedAt = new Date();
            item.shipdayCreationStatus = 'SUCCESS';
            item.shipdayResponse = shipdayResponse;
            item.shipdayError = null;
          }
        } catch (shipdayError) {
          item.shipdayCreationStatus = 'FAILED';
          item.shipdayError = {
            message: shipdayError.message || 'Shipday delivery creation failed',
            statusCode: shipdayError.statusCode || null,
            responseBody: shipdayError.responseBody || null,
            date: new Date().toISOString(),
          };
          console.error(
            'Shipday delivery creation failed after order acceptance',
            {
              orderId: item._id.toString(),
              orderNumber: item.orderNumber,
              statusCode: item.shipdayError.statusCode,
              responseBody: item.shipdayError.responseBody,
              message: item.shipdayError.message,
            }
          );
        }
      } else {
        console.log('Shipday delivery creation skipped for claimed order', {
          orderId: item._id.toString(),
          orderNumber: item.orderNumber,
        });
      }
    }

    if (
      orderStatus === 'READY_FOR_PICKUP' &&
      previousOrderStatus !== 'READY_FOR_PICKUP' &&
      shouldCreateShipdayDelivery(item)
    ) {
      try {
        const shipdayStatusResponse = await updateShipdayReadyForPickup(item);
        if (shipdayStatusResponse) {
          item.shipdayStatusResponse = {
            ...(item.shipdayStatusResponse || {}),
            readyForPickup: shipdayStatusResponse,
            readyForPickupAt: new Date().toISOString(),
          };
          item.shipdayStatusError = null;
        }
      } catch (shipdayStatusError) {
        item.shipdayStatusError = {
          action: 'READY_FOR_PICKUP',
          message:
            shipdayStatusError.message ||
            'Shipday ready for pickup update failed',
          statusCode: shipdayStatusError.statusCode || null,
          responseBody: shipdayStatusError.responseBody || null,
          date: new Date().toISOString(),
        };
        console.error('Shipday ready for pickup update failed', {
          orderId: item._id.toString(),
          orderNumber: item.orderNumber,
          statusCode: item.shipdayStatusError.statusCode,
          responseBody: item.shipdayStatusError.responseBody,
          message: item.shipdayStatusError.message,
        });
      }
    }

    await item.save();

    try {
      if (orderStatus) {
        if (orderStatus === 'CANCEL') {
          const ft = await FoodTruckService.getById(item.foodTruckId);
          if (ft) {
            await CustomNotification.sendOrderStatusNotification(
              { _id: ft.userId },
              id,
              orderStatus
            );
          }
        } else if (item.orderSource !== 'VENDOR_POS') {
          await CustomNotification.sendOrderStatusNotification(
            { _id: item.userId },
            id,
            orderStatus
          );
        }

        if (
          WALK_UP_ORDER_SOURCES.includes(item.orderSource) &&
          ['READY_FOR_PICKUP', 'COMPLETED'].includes(orderStatus) &&
          previousOrderStatus !== orderStatus
        ) {
          const foodTruck = await FoodTruckService.getById(item.foodTruckId);
          const smsResult = await sendWalkUpGuestSms({
            order: item,
            status: orderStatus,
            foodTruck,
          });
          if (smsResult?.skipped) {
            console.log('Walk-up guest SMS skipped', {
              orderId: item._id?.toString(),
              orderNumber: item.orderNumber,
              orderStatus,
              orderSource: item.orderSource,
              reason: smsResult.reason,
              hasGuestPhone: !!item.guestCustomer?.phone,
            });
          }
        }
      }
    } catch (e) {
      console.error('Walk-up guest SMS failed', {
        orderId: item._id?.toString(),
        orderNumber: item.orderNumber,
        orderStatus,
        orderSource: item.orderSource,
        message: e.message,
      });
    }

    return res.data(
      { [`${entityName.toLocaleLowerCase()}`]: item },
      `${entityName} updated`
    );
  } catch (e) {
    return next(e);
  }
};

exports.shipdayUpdate = async (req, res, next) => {
  try {
    const apiKey = req.headers['x-api-key'];
    if (!process.env.BACKEND_API_KEY) {
      return res.status(500).json({
        success: false,
        message: 'BACKEND_API_KEY is not configured',
      });
    }

    if (apiKey !== process.env.BACKEND_API_KEY) {
      return res.status(401).json({ success: false, message: 'Unauthorized' });
    }

    const {
      orderId,
      status,
      driverName = null,
      deliveryTime = null,
      eventId = null,
      rawPayload = null,
    } = req.body || {};

    console.log('Shipday update incoming payload:', req.body);

    if (!orderId || !status) {
      return res.status(400).json({
        success: false,
        message: 'orderId and status are required',
      });
    }

    const mappedStatus = SHIPDAY_STATUS_MAP[normalizeShipdayStatus(status)];
    console.log('Shipday update mapped status:', {
      orderId,
      status,
      mappedStatus,
    });

    if (!mappedStatus) {
      return res.status(400).json({
        success: false,
        message: 'Unsupported Shipday status',
      });
    }

    const order = await OrderModel.findOne(
      getShipdayOrderFilter(orderId)
    ).lean();
    if (!order) {
      return res.status(404).json({
        success: false,
        message: 'Order not found',
      });
    }

    const existingEventIds =
      order.shipdayResponse?.processedEventIds ||
      order.shipdayResponse?.shipdayWebhookEvents ||
      [];
    const processedEventIds = Array.isArray(existingEventIds)
      ? existingEventIds
      : [];

    if (eventId && processedEventIds.includes(eventId)) {
      console.log('Shipday update duplicate event ignored:', {
        orderId,
        eventId,
      });
      return res.json({ success: true });
    }

    const statusSort = {
      PLACED: 1,
      ACCEPTED: 2,
      PREPARING: 3,
      READY_FOR_PICKUP: 4,
      DRIVER_PICKED_UP: 5,
      DELIVERED: 6,
      COMPLETED: 7,
      CANCEL: 8,
      REJECTED: 8,
    };

    if (
      statusSort[mappedStatus] &&
      statusSort[order.orderStatus] &&
      statusSort[mappedStatus] < statusSort[order.orderStatus]
    ) {
      console.log('Shipday update stale status ignored:', {
        orderId,
        currentStatus: order.orderStatus,
        mappedStatus,
      });
      return res.json({ success: true });
    }

    const now = new Date();
    const update = {
      orderStatus: mappedStatus,
      status: mappedStatus,
      driverName,
      deliveryTime,
      updatedAt: now,
      shipdayResponse: {
        ...(order.shipdayResponse || {}),
        latestWebhook: rawPayload,
        latestWebhookStatus: status,
        latestMappedStatus: mappedStatus,
        latestDriverName: driverName,
        latestDeliveryTime: deliveryTime,
        latestWebhookReceivedAt: now,
        processedEventIds: eventId
          ? [...processedEventIds, eventId]
          : processedEventIds,
      },
    };

    if (mappedStatus === 'READY_FOR_PICKUP') {
      update['statusTime.readyAt'] = order.statusTime?.readyAt || now;
    }

    if (mappedStatus === 'DRIVER_PICKED_UP') {
      update['statusTime.driverPickedUpAt'] =
        order.statusTime?.driverPickedUpAt || now;
    }

    if (mappedStatus === 'DELIVERED') {
      update['statusTime.deliveredAt'] = order.statusTime?.deliveredAt || now;
    }

    if (mappedStatus === 'COMPLETED') {
      update['statusTime.completedAt'] = order.statusTime?.completedAt || now;
    }

    const result = await OrderModel.collection.updateOne(
      { _id: order._id },
      { $set: update }
    );

    console.log('Shipday update DB result:', {
      orderId,
      eventId,
      matchedCount: result.matchedCount,
      modifiedCount: result.modifiedCount,
    });

    if (result.modifiedCount && order.orderStatus !== mappedStatus) {
      try {
        await CustomNotification.sendOrderStatusNotification(
          { _id: order.userId },
          order._id,
          mappedStatus
        );
      } catch (notificationError) {
        console.error('Shipday status notification failed', {
          orderId,
          mappedStatus,
          message: notificationError.message,
        });
      }
    }

    return res.json({ success: true });
  } catch (e) {
    return next(e);
  }
};

exports.getVendorDashboard = async (req, res, next) => {
  try {
    const {
      query: { foodTruckId },
      user,
    } = req;

    if (!foodTruckId) {
      return res.error(new Error('Food truck ID is required'), 400);
    }

    // Verify user has access to this food truck
    const foodTruck = await FoodTruckService.getByData(
      { _id: foodTruckId, userId: user._id },
      { singleResult: true }
    );

    if (!foodTruck) {
      return res.error(new Error('Food truck not found or access denied'), 404);
    }

    const fallbackVendorTierRate = await getFoodTruckVendorTierRate(foodTruck);
    const vendorHomeData = await Service.getVendorDashboardCountDetails(
      foodTruck,
      fallbackVendorTierRate
    );

    return res.data(
      { vendorHomeData },
      'Vendor Home data retrieved successfully'
    );
  } catch (e) {
    return next(e);
  }
};
/**
 * Get vendor earnings with free dessert amounts
 * Support GET request
 *
 * @param req
 * @param res
 * @param next
 * @returns {Promise<*>}
 */
exports.getVendorEarnings = async (req, res, next) => {
  try {
    const {
      query: {
        foodTruckId,
        startDate,
        endDate,
        locationId,
        truckUnitId,
        employeeInternalId,
        paymentMethod,
        refundCancelStatus,
        includeEmployeeAnalytics = 'true',
      },
      user,
    } = req;

    if (!foodTruckId) {
      return res.error(new Error('Food truck ID is required'), 400);
    }

    // Verify user has access to this food truck
    const foodTruck = await FoodTruckService.getByData(
      { _id: foodTruckId, userId: user._id },
      { singleResult: true }
    );

    if (!foodTruck) {
      return res.error(new Error('Food truck not found or access denied'), 404);
    }

    const fallbackVendorTierRate = await getFoodTruckVendorTierRate(foodTruck);
    const earnings = await Service.getVendorEarningsWithFreeDessert(
      foodTruck,
      startDate,
      endDate,
      truckUnitId,
      fallbackVendorTierRate
    );
    const earningsFulldata = await Service.getVendorEarningsWithFreeDessertTest(
      foodTruck,
      fallbackVendorTierRate,
      truckUnitId
    );
    const salesSummary = await Service.getVendorSalesSummary({
      foodTruck,
      startDate,
      endDate,
      locationId,
      truckUnitId,
      paymentMethod,
    });
    const employeeAnalytics =
      includeEmployeeAnalytics === 'false'
        ? null
        : await EmployeeSessionService.getVendorEmployeeAnalytics({
            vendorUserId: user._id,
            foodTruck,
            startDate,
            endDate,
            locationId,
            truckUnitId,
            employeeInternalId,
            paymentMethod,
            refundCancelStatus,
          });

    return res.data(
      { earnings, earningsFulldata, salesSummary, employeeAnalytics },
      'Vendor earnings retrieved successfully'
    );
  } catch (e) {
    return next(e);
  }
};

/**
 * Get free dessert eligibility for the authenticated customer
 * Support GET request
 *
 * @param req
 * @param res
 * @param next
 * @returns {Promise<*>}
 */
exports.getFreeDessertEligibility = async (req, res, next) => {
  try {
    const { user } = req;

    // Fetch global free dessert settings
    const settings = await SettingService.getByData({}, { singleResult: true });

    const isFeatureEnabled = !!settings?.isFreeDessertEnabled;
    const configuredAmount = Number(settings?.freeDessertAmount || 0);
    const thresholdOrderCount = Number(settings?.freeDessertOrderCount || 0);

    // If user already redeemed once, they are never eligible again
    // Count user's completed orders and applied redemptions (for recurring logic)
    const completedOrders = await Service.getCount({
      userId: user._id,
      orderStatus: { $in: ['DELIVERED', 'COMPLETED'] },
      deletedAt: null,
    });
    const priorRedemptionCount = await Service.getCount({
      userId: user._id,
      freeDessertApplied: true,
      deletedAt: null,
    });

    const nextOrderNumber = completedOrders + 1;
    const maxEligibleRedemptions = Math.floor(
      nextOrderNumber / Math.max(thresholdOrderCount, 1)
    );
    const isEligibleNow = Boolean(
      isFeatureEnabled &&
        configuredAmount > 0 &&
        thresholdOrderCount > 0 &&
        nextOrderNumber % thresholdOrderCount === 0 &&
        priorRedemptionCount < maxEligibleRedemptions
    );

    const ordersRemainingRaw = thresholdOrderCount - nextOrderNumber;
    const ordersRemaining = ordersRemainingRaw > 0 ? ordersRemainingRaw : 0;

    return res.data(
      {
        eligibility: {
          isFreeDessertEnabled: isFeatureEnabled,
          isEligibleNow,
          freeDessertAmount: isEligibleNow ? configuredAmount : 0,
          freeDessertOrderCount: thresholdOrderCount,
          userCompletedOrders: completedOrders,
          nextOrderNumber,
          ordersRemaining,
          alreadyRedeemed: priorRedemptionCount > 0,
        },
      },
      'Free dessert eligibility'
    );
  } catch (e) {
    return next(e);
  }
};

exports.getVendorEarningsList = async (req, res, next) => {
  try {
    const {
      query: {
        foodTruckId,
        limit = 10,
        page = 1,
        search = '',
        earning_list = 'daily',
        is_list = 'normal',
        startDate = null,
        endDate = null,
      },
      user,
    } = req;

    if (!foodTruckId) {
      return res.error(new Error('Food truck ID is required'), 400);
    }

    const foodTruck = await FoodTruckService.getByData(
      { _id: foodTruckId, userId: user._id },
      { singleResult: true }
    );

    if (!foodTruck) {
      return res.error(new Error('Food truck not found or access denied'), 404);
    }

    if (startDate && !endDate) {
      return res.error(
        new Error('endDate is required when startDate is provided'),
        404
      );
    }
    if (!startDate && endDate) {
      return res.error(
        new Error('startDate is required when endDate is provided'),
        404
      );
    }
    if (startDate && endDate) {
      const start = new Date(startDate);
      const end = new Date(endDate);
      if (end < start) {
        return res.error(
          new Error('endDate must be greater than or equal to startDate'),
          404
        );
      }
    }
    const {
      data,
      total,
      earning_total,
      totalFreeDessertAmount,
      totalFreeDessertCount,
      cashEarning,
      digitalEarning,
    } = await Service.getVendorEarningList(
      limit,
      page,
      user,
      search,
      foodTruck,
      earning_list,
      is_list,
      startDate,
      endDate,
      await getFoodTruckVendorTierRate(foodTruck)
    );
    return res.data(
      {
        data,
        total,
        page: Number(page),
        totalPages: Math.ceil(total / limit),
        earnings_total: earning_total,
        cashEarning: cashEarning,
        digitalEarning: digitalEarning,
        totalFreeDessertAmount: totalFreeDessertAmount,
        totalFreeDessertCount: totalFreeDessertCount,
      },
      `${earning_list} earnings fetched successfully.`
    );
  } catch (e) {
    console.error('Error in getVendorEarningsList:', e);
    return next(e);
  }
};
