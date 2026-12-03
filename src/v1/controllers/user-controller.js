const {
  UserService: Service,
  FoodTruckService,
  FavoriteFoodTruckService,
  AddressService,
  BankDetailService,
  OrderService,
  SettingService,
  AdminNotificationService,
  VendorEmployeeService,
} = require('../services');
const EncryptionService = require('../../helper/encryption');
const { normalizeVendorPlan } = require('../../helper/vendor-plan-helper');
const {
  buildPayoutAccountUpdate,
  buildTaxIdUpdate,
  sanitizeCoordinatorProfile,
} = require('../../helper/event-coordinator-profile');
const { buildCoordinatorAddressUpdate } = require('../../helper/coordinator-address-helper');
const { applyVendorScheduleTimeZoneCache } = require('../../helper/vendor-schedule-timezone');
const bcrypt = require('bcrypt');
const entityName = 'User';
const MailHelper = require('../../helper/mail-helper');
const Utils = require('../../helper/utils');
const disposableDomains = require('disposable-email-domains');
const {
  buildBankDetailUpdate,
  hydrateLegacyWalletPaymentHandle,
} = require('../../helper/bank-detail-payment-method');
const CustomNotification = require('../../helper/custom-notification');
const { hydrateEventVendorUser } = require('../../helper/event-vendor-user-hydration');
const { normalizeCoordinatorSocialMedia } = require('../../helper/social-media-handle');

const assertBankDetailAccess = (user) => {
  if (user?.userType === 'VENDOR') return;
  if (
    user?.userType === 'CUSTOMER' &&
    user?.isEventCoordinator === true &&
    user?.eventCoordinatorPayoutEligibility === 'ENABLED'
  ) {
    return;
  }
  const error = new Error('Bank details are available after coordinator payout eligibility is enabled.');
  error.code = 403;
  throw error;
};

const getPushTokenOwner = (user) =>
  user.userType === 'EMPLOYEE'
    ? VendorEmployeeService.getById(user._id)
    : Service.getById(user._id);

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
        userType,
        status,
        inactive,
        profileComplete,
      },
      params: { id: _id },
    } = req;
    if (_id) {
      let item = await Service.getById(_id);
      if (item) {
        item = item.toObject();
        delete item.password;
        delete item.changePassToken;

        if (item.userType === 'VENDOR') {
          if (item.vendorSubtype === 'EVENT_VENDOR') {
            await hydrateEventVendorUser(item);
          } else {
            item.foodTruck = await FoodTruckService.getByData(
            { userId: item._id },
            {
              singleResult: true,
              lean: true,
              populate: ['cuisine', 'addOns', 'planId'],
            }
          );
          if (item.foodTruck) {
            if (
              item.foodTruck.planId &&
              typeof item.foodTruck.planId === 'object'
            ) {
              item.foodTruck.plan = normalizeVendorPlan(item.foodTruck.planId);
              item.foodTruck.planId = item.foodTruck.plan._id;
            }

            const rating = await FoodTruckService.getRatting([item.foodTruck]);
            item.foodTruck.avgRate =
              rating[item.foodTruck._id.toString()].avgRate || 0;
            item.foodTruck.totalReviews =
              rating[item.foodTruck._id.toString()].totalReviews || 0;
          }
          }

          // Add bank details for vendors (encrypted for frontend)
          const bankDetail = await BankDetailService.getByData(
            { userId: item._id },
            { singleResult: true, lean: true }
          );

          if (bankDetail) {
            // Encrypt bank details before sending to frontend
            item.bankDetail = EncryptionService.encryptFields(bankDetail, [
              'accountHolderName',
              'phoneNumber',
              'walletPaymentHandle',
              'bankName',
              'accountNumber',
              'routingNumber',
              'accountType',
              'remittanceEmail',
              'currency',
              'swiftCode',
              'iban',
              'paymentMethod',
              "bankAddressLine1",
              "bankAddressLine2",
              "bankCity",
              "bankState",
              "bankPostal",
            ]);
          }
        }
      }
      return res.data(
        { [`${entityName.toLocaleLowerCase()}`]: sanitizeCoordinatorProfile(item) },
        `${entityName} item`
      );
    }

    if (userType === 'VENDOR') {
      const resData = await Service.getVendorWithFoodTruck(
        limit,
        page,
        search,
        status,
        inactive,
        profileComplete
      );

      return res.data(
        {
          [`${entityName.toLocaleLowerCase()}List`]: resData.data,
          total: resData.total,
          page,
          totalPages:
            resData.total < limit ? 1 : Math.ceil(resData.total / limit),
        },
        `${entityName} items`
      );
    }

    let q = {};
    if (search && search.trim()) {
      q = {
        $or: [
          { email: { $regex: search.trim().toLowerCase(), $options: 'i' } },
          { firstName: { $regex: search.trim().toLowerCase(), $options: 'i' } },
          { lastName: { $regex: search.trim().toLowerCase(), $options: 'i' } },
          {
            mobileNumber: {
              $regex: search.trim().toLowerCase(),
              $options: 'i',
            },
          },
        ],
      };
    }
    q['$and'] = [
      { userType },
      { verified: true },
      ...(status ? [{ requestStatus: status }] : []),
      ...(inactive === 'inactive' ? [{ inactive: true }] : []),
    ];
    const data = (
      await Service.getByData(
        { ...q, userType: { $nin: ['SUPER_ADMIN'] } },
        { paging: { limit, page }, lean: true, sort: { createdAt: -1 } }
      )
    ).map((item) => {
      delete item.password;
      delete item.changePassToken;
      return sanitizeCoordinatorProfile(item);
    });

    const total = await Service.getCount({
      ...q,
      userType: { $ne: 'SUPER_ADMIN' },
    });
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
    return next(e);
  }
};

exports.listEventCoordinators = async (req, res, next) => {
  try {
    const {
      query: { limit = 10, page = 1, search, status },
    } = req;

    const searchText = String(search || '').trim();
    const coordinatorProfileFilter = {
      userType: 'CUSTOMER',
      $or: [
        { isEventCoordinator: true },
        { eventCoordinatorCompanyName: { $nin: [null, ''] } },
        { eventCoordinatorTaxIdMasked: { $nin: [null, ''] } },
        { eventCoordinatorPaymentPreference: { $nin: [null, ''] } },
      ],
    };

    const query = {
      ...coordinatorProfileFilter,
      ...(status === 'enabled'
        ? { isEventCoordinator: true }
        : status === 'disabled'
          ? { isEventCoordinator: false }
          : {}),
      ...(searchText
        ? {
            $and: [
              {
                $or: [
                  { email: { $regex: searchText, $options: 'i' } },
                  { firstName: { $regex: searchText, $options: 'i' } },
                  { lastName: { $regex: searchText, $options: 'i' } },
                  { mobileNumber: { $regex: searchText, $options: 'i' } },
                  {
                    eventCoordinatorCompanyName: {
                      $regex: searchText,
                      $options: 'i',
                    },
                  },
                ],
              },
            ],
          }
        : {}),
    };

    const data = (
      await Service.getByData(query, {
        paging: { limit, page },
        lean: true,
        sort: { updatedAt: -1 },
      })
    ).map((item) => {
      delete item.password;
      delete item.changePassToken;
      return sanitizeCoordinatorProfile(item);
    });

    const total = await Service.getCount(query);

    return res.data(
      {
        eventCoordinatorList: data,
        total,
        page,
        totalPages: total < limit ? 1 : Math.ceil(total / limit),
      },
      'Event coordinator items'
    );
  } catch (e) {
    return next(e);
  }
};

exports.changeEventCoordinatorStatus = async (req, res, next) => {
  try {
    const {
      params: { id },
      body: { isEventCoordinator },
    } = req;

    const item = await Service.getById(id);
    if (!item || item.userType !== 'CUSTOMER') {
      return res.message('event coordinator not found', 404);
    }

    item.isEventCoordinator = !!isEventCoordinator;
    await item.save();

    return res.data(
      { user: sanitizeCoordinatorProfile(item) },
      'Event coordinator status updated'
    );
  } catch (e) {
    return next(e);
  }
};

/**
 * To add entry to given collection
 * Support POST request
 *
 * @param req
 * @param res
 * @param next
 * @returns {Promise<*>}
 */
// exports.add = async (req, res, next) => {
//   try {
//     let {
//       body: { email, firstName, lastName, password },
//     } = req;
//
//     const emailExists = await Service.getByData(
//       {
//         email: { $regex: `\\b${email}\\b`, $options: 'i' },
//       },
//       { singleResult: true }
//     );
//     if (emailExists) {
//       return res.message(`User with this email is already exists`, 409);
//     }
//
//     let data = await Service.create({
//       email,
//       firstName,
//       lastName,
//       password,
//       verified: true,
//     });
//
//     return res.data(
//       { [`${entityName.toLocaleLowerCase()}`]: data },
//       `${entityName} created`
//     );
//   } catch (e) {
//     return next(e);
//   }
// };

/**
 * To update entry to given collection
 * Support PUT request
 *
 * @param req
 * @param res
 * @param next
 * @returns {Promise<*>}
 */
exports.update = async (req, res, next) => {
  try {
    let {
      body: {
        firstName,
        lastName,
        profilePic,
        countryCode,
        mobileNumber,
        password,
        addressLine1,
        addressLine2,
        addressCity,
        addressState,
        addressCountry,
        addressPostal,
        isEventCoordinator,
        eventCoordinatorCompanyName,
        eventCoordinatorCompanyAddress,
        socialMedia,
        eventCoordinatorEin,
        eventCoordinatorTaxIdType,
        eventCoordinatorTaxId,
        eventCoordinatorExpectsTicketSales,
        eventCoordinatorExpectsVendorFees,
        eventCoordinatorAddressLine1,
        eventCoordinatorAddressLine2,
        eventCoordinatorAddressCity,
        eventCoordinatorAddressState,
        eventCoordinatorAddressZip,
        eventCoordinatorFormattedAddress,
        eventCoordinatorPlaceId,
        eventCoordinatorPaymentPreference,
        eventCoordinatorPaymentHandle,
        eventCoordinatorPaymentQrCodeUrl,
        eventCoordinatorDirectDepositRoutingNumber,
        eventCoordinatorDirectDepositAccountNumber,
        eventCoordinatorBankName,
        eventCoordinatorBankAddressLine1,
        eventCoordinatorBankAddressLine2,
        eventCoordinatorBankCity,
        eventCoordinatorBankState,
        eventCoordinatorBankPostal,
        // mailing,
      },
      params: { id: _id },
      user,
    } = req;

    if (user.userType !== 'SUPER_ADMIN' && _id !== user._id.toString()) {
      return res.message(`You doesn't have access to this route`, 409);
    }

    let existRecord = await Service.getById(_id);
    if (!existRecord) {
      return res.message(`user not found`, 409);
    }

    if (firstName) {
      existRecord.firstName = firstName;
    }

    if (lastName) {
      existRecord.lastName = lastName;
    }

    if (profilePic) {
      existRecord.profilePic = profilePic;
    }

    if (countryCode) {
      existRecord.countryCode = countryCode;
    }

    if (mobileNumber) {
      existRecord.mobileNumber = mobileNumber;
    }

    // if (mailing) {
    //   existRecord.mailing = mailing;
    // } 
    if (addressLine1) existRecord.addressLine1 = addressLine1;
    // Preserve Address Line 2 as an optional field and allow a vendor to
    // clear an old apartment/suite value from Legal Payee Compliance.
    if (Object.prototype.hasOwnProperty.call(req.body, 'addressLine2')) {
      existRecord.addressLine2 = addressLine2 || '';
    }
    const scheduleAddressChanged =
      (addressState && addressState !== existRecord.addressState) ||
      (addressCity && addressCity !== existRecord.addressCity) ||
      (addressPostal && addressPostal !== existRecord.addressPostal);
    if (addressState) existRecord.addressState = addressState;
    if (addressCity) existRecord.addressCity = addressCity;
    if (addressCountry) existRecord.addressCountry = addressCountry;
    if (addressPostal) existRecord.addressPostal = addressPostal;

    if (isEventCoordinator !== undefined) {
      existRecord.isEventCoordinator = isEventCoordinator;
      if (isEventCoordinator) {
        // Coordinator identity now belongs to coordinator compliance. Keep
        // legacy values intact until that workflow migrates them; a simple
        // free/paid preference save must never erase them.
        if (Object.prototype.hasOwnProperty.call(req.body, 'eventCoordinatorCompanyName')) {
          existRecord.eventCoordinatorCompanyName = eventCoordinatorCompanyName || null;
        }
        if (Object.prototype.hasOwnProperty.call(req.body, 'eventCoordinatorCompanyAddress')) {
          existRecord.eventCoordinatorCompanyAddress = eventCoordinatorCompanyAddress || null;
        }
        if (Object.prototype.hasOwnProperty.call(req.body, 'socialMedia')) {
          existRecord.socialMedia = normalizeCoordinatorSocialMedia(socialMedia);
        }
        if (eventCoordinatorTaxId || eventCoordinatorEin) {
          Object.assign(
            existRecord,
            buildTaxIdUpdate({
              type: eventCoordinatorTaxIdType || 'EIN',
              value: eventCoordinatorTaxId || eventCoordinatorEin,
            })
          );
        }
        if (Object.prototype.hasOwnProperty.call(req.body, 'eventCoordinatorExpectsTicketSales')) {
          existRecord.eventCoordinatorExpectsTicketSales = Boolean(eventCoordinatorExpectsTicketSales);
        }
        if (Object.prototype.hasOwnProperty.call(req.body, 'eventCoordinatorExpectsVendorFees')) {
          existRecord.eventCoordinatorExpectsVendorFees = Boolean(eventCoordinatorExpectsVendorFees);
        }
        Object.assign(
          existRecord,
          buildCoordinatorAddressUpdate(req.body, { partial: true })
        );
        if (
          !Object.prototype.hasOwnProperty.call(req.body, 'eventCoordinatorAddressLine1') &&
          Object.prototype.hasOwnProperty.call(req.body, 'eventCoordinatorCompanyAddress')
        ) {
          existRecord.eventCoordinatorAddressLine1 = eventCoordinatorCompanyAddress || null;
        }
        if (
          !Object.prototype.hasOwnProperty.call(req.body, 'eventCoordinatorFormattedAddress') &&
          Object.prototype.hasOwnProperty.call(req.body, 'eventCoordinatorCompanyAddress')
        ) {
          existRecord.eventCoordinatorFormattedAddress = eventCoordinatorCompanyAddress || null;
        }
        const paymentPreferenceProvided = Object.prototype.hasOwnProperty.call(
          req.body,
          'eventCoordinatorPaymentPreference'
        );
        const paymentPreference = paymentPreferenceProvided
          ? eventCoordinatorPaymentPreference || null
          : existRecord.eventCoordinatorPaymentPreference || null;
        const qrCodeProvided = Object.prototype.hasOwnProperty.call(
          req.body,
          'eventCoordinatorPaymentQrCodeUrl'
        );
        const effectiveQrCodeUrl = qrCodeProvided
          ? eventCoordinatorPaymentQrCodeUrl || null
          : existRecord.eventCoordinatorPaymentQrCodeUrl || null;
        const effectiveRoutingNumber =
          eventCoordinatorDirectDepositRoutingNumber ||
          existRecord.eventCoordinatorDirectDepositRoutingNumber ||
          null;
        const payoutSetupRequired =
          existRecord.eventCoordinatorExpectsTicketSales === true ||
          existRecord.eventCoordinatorExpectsVendorFees === true;
        const requiresBankDetails = payoutSetupRequired && ['ACH', 'CHECK'].includes(paymentPreference);
        if (requiresBankDetails) {
          if (!effectiveRoutingNumber) {
            const error = new Error('Routing number is required for ACH or check payments.');
            error.code = 400;
            throw error;
          }
          if (
            !eventCoordinatorDirectDepositAccountNumber &&
            !existRecord.eventCoordinatorDirectDepositAccountNumberEncrypted
          ) {
            const error = new Error('Account number is required for ACH or check payments.');
            error.code = 400;
            throw error;
          }
          if (!eventCoordinatorBankName || !eventCoordinatorBankAddressLine1 || !eventCoordinatorBankCity || !eventCoordinatorBankState || !eventCoordinatorBankPostal) {
            const error = new Error('Complete bank name and address are required for ACH or check payments.');
            error.code = 400;
            throw error;
          }
        } else if (payoutSetupRequired && paymentPreference && !effectiveQrCodeUrl) {
          const error = new Error('A QR code is required for the selected coordinator payment preference.');
          error.code = 400;
          throw error;
        }
        existRecord.eventCoordinatorPaymentPreference = paymentPreference;
        existRecord.eventCoordinatorPaymentHandle =
          paymentPreference && !requiresBankDetails
            ? eventCoordinatorPaymentHandle || null
            : null;
        existRecord.eventCoordinatorPaymentQrCodeUrl =
          paymentPreference && !requiresBankDetails
            ? effectiveQrCodeUrl
            : null;
        existRecord.eventCoordinatorDirectDepositRoutingNumber =
          requiresBankDetails
            ? effectiveRoutingNumber
            : null;
        existRecord.eventCoordinatorBankName = requiresBankDetails ? eventCoordinatorBankName : null;
        existRecord.eventCoordinatorBankAddressLine1 = requiresBankDetails ? eventCoordinatorBankAddressLine1 : null;
        existRecord.eventCoordinatorBankAddressLine2 = requiresBankDetails ? eventCoordinatorBankAddressLine2 || null : null;
        existRecord.eventCoordinatorBankCity = requiresBankDetails ? eventCoordinatorBankCity : null;
        existRecord.eventCoordinatorBankState = requiresBankDetails ? eventCoordinatorBankState : null;
        existRecord.eventCoordinatorBankPostal = requiresBankDetails ? eventCoordinatorBankPostal : null;
        if (requiresBankDetails && eventCoordinatorDirectDepositAccountNumber) {
          Object.assign(
            existRecord,
            buildPayoutAccountUpdate({
              value: eventCoordinatorDirectDepositAccountNumber,
            })
          );
        } else if (!requiresBankDetails) {
          existRecord.eventCoordinatorDirectDepositAccountNumberEncrypted = null;
          existRecord.eventCoordinatorDirectDepositAccountNumberMasked = null;
        }
      }
    }

    if (password && user.userType === 'SUPER_ADMIN') {
      existRecord.password = password;
    }

    await existRecord.save();

    if (existRecord.userType === 'VENDOR' && scheduleAddressChanged) {
      const foodTruck = await FoodTruckService.getByData(
        { userId: existRecord._id },
        { singleResult: true }
      );
      if (foodTruck && applyVendorScheduleTimeZoneCache(foodTruck, existRecord)) {
        await foodTruck.save();
      }
    }

    return res.data(
      {
        [`${entityName.toLocaleLowerCase()}`]:
          sanitizeCoordinatorProfile(existRecord),
      },
      `${entityName} updated`
    );
  } catch (e) {
    return next(e);
  }
};

/**
 * To change password entry to given collection
 * Support PUT request
 *
 * @param req
 * @param res
 * @param next
 * @returns {Promise<*>}
 */
exports.changePassword = async (req, res, next) => {
  try {
    let {
      body: { currentPassword, newPassword },
      params: { id },
      user,
    } = req;

    if (user.userType !== 'SUPER_ADMIN' && id !== user._id.toString()) {
      return res.message(`You doesn't have access to this route`, 409);
    }

    const existRecord = await Service.getById(id);
    if (!existRecord) {
      return res.message(`user not found`, 409);
    }

    const isMatching = await bcrypt.compare(
      currentPassword,
      existRecord.password
    );
    if (!isMatching) {
      return res.message(`Current Password is not valid`, 409);
    }
    if (newPassword) {
      existRecord.password = newPassword;
    }

    await existRecord.save();
    return res.message(`Your password is Updated`);
  } catch (e) {
    return next(e);
  }
};

/**
 * To change status to given collection
 * Support PUT request
 *
 * @param req
 * @param res
 * @param next
 * @returns {Promise<*>}
 */
exports.changeStatus = async (req, res, next) => {
  try {
    let {
      body: { inactive },
      params: { id: _id },
    } = req;

    const existRecord = await Service.getByData(
      { _id, userType: { $ne: 'SUPER_ADMIN' } },
      { singleResult: true }
    );
    if (!existRecord) {
      return res.message(`user not found`, 409);
    }

    existRecord.inactive = inactive;

    await existRecord.save();
    return res.message(`Status is Updated`);
  } catch (e) {
    return next(e);
  }
};

/**
 * To change status to given collection
 * Support PUT request
 *
 * @param req
 * @param res
 * @param next
 * @returns {Promise<*>}
 */
exports.changeRequest = async (req, res, next) => {
  try {
    let {
      body: { requestStatus, reasonForRejection },
      params: { id: _id },
    } = req;

    const existRecord = await Service.getByData(
      { _id, userType: 'VENDOR' },
      { singleResult: true }
    );
    if (!existRecord) {
      return res.message(`user not found`, 409);
    }
    if (existRecord.vendorSubtype === 'EVENT_VENDOR') {
      const lifecycleError = new Error('Review Marketplace Vendors from the Marketplace Vendor approval queue');
      lifecycleError.code = 409;
      throw lifecycleError;
    }

    existRecord.requestStatus = requestStatus;
    if (reasonForRejection && requestStatus === 'REJECTED') {
      existRecord.reasonForRejection = reasonForRejection;
    } else {
      existRecord.reasonForRejection = null;
    }

    await existRecord.save();

    await FoodTruckService.update(
      { userId: _id },
      { inactive: requestStatus !== 'APPROVED' }
    );

    try {
      await CustomNotification.sendStatusNotificationToVendor(
        { _id: existRecord._id },
        requestStatus
      );

      await MailHelper.sendRequestStatusToVendor(
        existRecord,
        requestStatus,
        reasonForRejection || ''
      );
    } catch (e) { }

    return res.message(`Status is Updated`);
  } catch (e) {
    return next(e);
  }
};

/**
 * Support GET request
 *
 * @param req
 * @param res
 * @param next
 * @returns {Promise<*>}
 */
exports.overview = async (req, res, next) => {
  try {
    return res.data(
      {
        totalVendor: await Service.getVendorCountWithFoodTruck('APPROVED'),
        pendingVendor: await Service.getVendorCountWithFoodTruck('PENDING'),
        rejectedVendor: await Service.getVendorCountWithFoodTruck('REJECTED'),
        totalUser: await Service.getCount({
          inactive: false,
          userType: 'CUSTOMER',
          verified: true,
        }),
        inactiveUser: await Service.getCount({
          inactive: true,
          userType: 'CUSTOMER',
          verified: true,
        }),
      },
      `${entityName} items`
    );
  } catch (e) {
    return next(e);
  }
};

/**
 * Support POST request
 *
 * @param req
 * @param res
 * @param next
 * @returns {Promise<*>}
 */
exports.listFavoriteFT = async (req, res, next) => {
  try {
    let {
      query: { limit = 10, page = 1, lat, long, search },
      user,
    } = req;

    const userLat = parseFloat(lat);
    const userLong = parseFloat(long);

    let { data, total } = await FavoriteFoodTruckService.getWithDetail(
      limit,
      page,
      search,
      user._id
    );

    data = data.map((item) => {
      item.foodTruck.locations = (item.foodTruck.locations || []).map((l) => {
        l.distanceInMeters = 0;
        if (lat !== undefined && long !== undefined && lat >= 0 && long >= 0) {
          l.distanceInMeters = Utils.getDistanceInMeters(
            l.lat,
            l.long,
            userLat,
            userLong
          );
        }
        return l;
      });
      return item;
    });

    return res.data(
      {
        favoriteList: data,
        total,
        page,
        totalPages: total < limit ? 1 : Math.ceil(total / limit),
      },
      `${entityName} items`
    );
  } catch (e) {
    return next(e);
  }
};

exports.addressList = async (req, res, next) => {
  try {
    let {
      query: { limit = 10, page = 1, search },
      params: { id: _id },
      user,
    } = req;
    if (_id) {
      let item = await AddressService.getById(_id);
      return res.data({ address: item }, `address item`);
    }

    let q = {};
    if (search && search.trim()) {
      q = {
        $or: [
          { title: { $regex: search.trim().toLowerCase(), $options: 'i' } },
          { address: { $regex: search.trim().toLowerCase(), $options: 'i' } },
        ],
      };
    }
    const data = await AddressService.getByData(
      { userId: user._id, ...q },
      { paging: { limit, page }, lean: true }
    );

    const total = await Service.getCount({
      userId: user._id,
      ...q,
    });

    return res.data(
      {
        addressList: data,
        total,
        page,
        totalPages: total < limit ? 1 : Math.ceil(total / limit),
      },
      `address items`
    );
  } catch (e) {
    return next(e);
  }
};

/**
 * Support POST request
 *
 * @param req
 * @param res
 * @param next
 * @returns {Promise<*>}
 */
exports.addAddress = async (req, res, next) => {
  try {
    let {
      body: { title, address, lat, long },
      user,
    } = req;

    const data = await AddressService.create({
      userId: user._id,
      title,
      address,
      lat,
      long,
    });

    return res.data({ address: data }, `address added`);
  } catch (e) {
    return next(e);
  }
};

/**
 * Support GET request
 *
 * @param req
 * @param res
 * @param next
 * @returns {Promise<*>}
 */
exports.getBankDetail = async (req, res, next) => {
  try {
    let { user } = req;
    assertBankDetailAccess(user);

    let data = await BankDetailService.getByData(
      { userId: user._id },
      { singleResult: true, lean: true }
    );
    console.log("ddat5a", data);
    if (data) {
      // decrypt bank details before sending to frontend
      data = EncryptionService.decryptFields(data, [
        'accountHolderName',
        'phoneNumber',
        'walletPaymentHandle',
        'bankName',
        'accountNumber',
        'routingNumber',
        'accountType',
        'remittanceEmail',
        'currency',
        'swiftCode',
        'iban',
        'paymentMethod',
        'paymentQrCodeUrl',
        "bankAddressLine1",
        "bankAddressLine2",
        "bankCity",
        "bankState",
        "bankPostal",
      ]);
      data = hydrateLegacyWalletPaymentHandle(data);
    }
    return res.data({ bankDetail: data }, `Bank detail`);
  } catch (e) {
    return next(e);
  }
};

/**
 * Customer: Free dessert progress for profile screen
 * Does not change existing response structures elsewhere
 */
exports.getFreeDessertProgress = async (req, res, next) => {
  try {
    const { user } = req;

    const settings = await SettingService.getByData({}, { singleResult: true });
    const threshold = Number(settings?.freeDessertOrderCount || 0);
    const amount = Number(settings?.freeDessertAmount || 0);
    const enabled = !!settings?.isFreeDessertEnabled;

    const completedOrders = await OrderService.getCount({
      userId: user._id,
      orderStatus: { $in: ['DELIVERED', 'COMPLETED'] },
      deletedAt: null,
    });
    const appliedRedemptions = await OrderService.getCount({
      userId: user._id,
      freeDessertApplied: true,
      deletedAt: null,
    });

    let ordersDoneInCurrentCycle = 0;
    let ordersRemainingInCurrentCycle = 0;
    let currentCycleTarget = threshold;
    let nextEligibleOrderNumber = null;

    if (threshold > 0) {
      ordersDoneInCurrentCycle = completedOrders % threshold;
      ordersRemainingInCurrentCycle = threshold - ordersDoneInCurrentCycle;
      if (ordersRemainingInCurrentCycle === threshold) {
        // Exactly at boundary means 0 done in current cycle
        ordersDoneInCurrentCycle = 0;
        ordersRemainingInCurrentCycle = threshold;
      }
      nextEligibleOrderNumber =
        Math.floor(completedOrders / threshold + 1) * threshold;
    }

    return res.data(
      {
        progress: {
          isFreeDessertEnabled: enabled,
          freeDessertAmount: amount,
          freeDessertOrderCount: threshold,
          userCompletedOrders: completedOrders,
          ordersDoneInCurrentCycle,
          currentCycleTarget,
          ordersRemainingInCurrentCycle,
          nextEligibleOrderNumber,
          totalRedemptionsUsed: appliedRedemptions,
        },
      },
      'Free dessert progress'
    );
  } catch (e) {
    return next(e);
  }
};

/**
 * Support POST request
 *
 * @param req
 * @param res
 * @param next
 * @returns {Promise<*>}
 */
exports.addBankDetail = async (req, res, next) => {
  try {
    let {
      body: {
        accountHolderName,
        phoneNumber,
        walletPaymentHandle,
        bankName,
        accountNumber,
        routingNumber,
        accountType,
        remittanceEmail,
        currency,
        swiftCode,
        iban,
        paymentMethod,
        paymentQrCodeUrl,
        bankAddressLine1,
        bankAddressLine2,
        bankCity,
        bankState,
        bankPostal,
      },
      user,
    } = req;
    assertBankDetailAccess(user);

    const customError = new Error();
    customError.code = 422;

    if (remittanceEmail) {
      const emailDomain = remittanceEmail.split('@')[1];
      if (disposableDomains.includes(emailDomain)) {
        customError.message = 'Disposable email addresses are not allowed.';
        throw customError;
      }
    }

    const data = await BankDetailService.updateTheDetail(
      user._id,
      buildBankDetailUpdate({
        accountHolderName,
        phoneNumber,
        walletPaymentHandle,
        bankName,
        accountNumber,
        routingNumber,
        accountType,
        remittanceEmail,
        currency,
        swiftCode,
        iban,
        paymentMethod,
        paymentQrCodeUrl,
        bankAddressLine1,
        bankAddressLine2,
        bankCity,
        bankState,
        bankPostal,
      })
    );

    const responseData = EncryptionService.decryptFields(
      data?.toObject ? data.toObject() : data,
      [
        'accountHolderName',
        'phoneNumber',
        'walletPaymentHandle',
        'bankName',
        'accountNumber',
        'routingNumber',
        'accountType',
        'remittanceEmail',
        'currency',
        'swiftCode',
        'iban',
        'paymentMethod',
        'paymentQrCodeUrl',
        'bankAddressLine1',
        'bankAddressLine2',
        'bankCity',
        'bankState',
        'bankPostal',
      ]
    );
    return res.data(
      { bankDetail: hydrateLegacyWalletPaymentHandle(responseData) },
      `Bank detail updated`
    );
  } catch (e) {
    return next(e);
  }
};

/**
 * Support PUT request
 *
 * @param req
 * @param res
 * @param next
 * @returns {Promise<*>}
 */
exports.updateAddress = async (req, res, next) => {
  try {
    let {
      body: { title, address, lat, long },
      params: { id: _id },
      user,
    } = req;

    const item = await AddressService.getByData(
      { userId: user._id, _id },
      { singleResult: true }
    );

    if (!item) {
      return res.error(new Error('Address not found'), 409);
    }

    if (title) {
      item.title = title;
    }

    if (address) {
      item.address = address;
    }

    if (lat) {
      item.lat = lat;
    }

    if (long) {
      item.long = long;
    }

    await item.save();

    return res.data({ address: item }, `address added`);
  } catch (e) {
    return next(e);
  }
};

/**
 * Support PUT request
 *
 * @param req
 * @param res
 * @param next
 * @returns {Promise<*>}
 */
exports.deleteAddress = async (req, res, next) => {
  try {
    let {
      params: { id: _id },
      user,
    } = req;

    await AddressService.destroy({ userId: user._id, _id });

    return res.message(`address deleted`);
  } catch (e) {
    return next(e);
  }
};

/**
 * Support POST request
 *
 * @param req
 * @param res
 * @param next
 * @returns {Promise<*>}
 */
exports.addFavoriteFT = async (req, res, next) => {
  try {
    let {
      params: { id: _id },
      user,
    } = req;

    const existRecord = await FavoriteFoodTruckService.getByData(
      { userId: user._id, foodTruckId: _id },
      { singleResult: true }
    );
    if (existRecord) {
      return res.message(`Already exists`, 409);
    }

    const data = await FavoriteFoodTruckService.create({
      userId: user._id,
      foodTruckId: _id,
    });

    return res.data({ favorite: data }, `favorite added`);
  } catch (e) {
    return next(e);
  }
};

/**
 * Support POST request
 *
 * @param req
 * @param res
 * @param next
 * @returns {Promise<*>}
 */
exports.removeFavoriteFT = async (req, res, next) => {
  try {
    let {
      params: { id: _id },
      user,
    } = req;

    await FavoriteFoodTruckService.destroy({
      userId: user._id,
      foodTruckId: _id,
    });

    return res.message(`favorite removed`);
  } catch (e) {
    return next(e);
  }
};

/**
 * Support POST request
 *
 * @param req
 * @param res
 * @param next
 * @returns {Promise<*>}
 */
exports.setFCMToken = async (req, res, next) => {
  try {
    const {
      body: { token, deviceId },
      user,
    } = req;

    const normalizedToken = String(token || '').trim();
    const normalizedDeviceId = String(deviceId || '').trim();

    if (!normalizedToken || !normalizedDeviceId) {
      return res.message('Token and device ID are required', 422);
    }

    const item = await getPushTokenOwner(user);
    const existingTokens = item.fcmTokens || [];

    // A device can refresh its FCM token at any time. Keep one current record
    // per device/token instead of adding a duplicate on every sign-in.
    item.fcmTokens = existingTokens.filter((entry) => {
      const entryToken = String(entry?.token || '').trim();
      const entryDeviceId = String(entry?.deviceId || '').trim();
      return (
        entryToken &&
        entryDeviceId &&
        entryToken !== normalizedToken &&
        entryDeviceId !== normalizedDeviceId
      );
    });
    item.fcmTokens.push({
      token: normalizedToken,
      deviceId: normalizedDeviceId,
    });

    await item.save();
    return res.data({ deviceId: normalizedDeviceId }, 'Token registered');
  } catch (e) {
    return next(e);
  }
};

/**
 * Support POST request
 *
 * @param req
 * @param res
 * @param next
 * @returns {Promise<*>}
 */
exports.updateFCMToken = async (req, res, next) => {
  try {
    const {
      params: { id: deviceId },
      body: { token },
      user,
    } = req;

    let data = null;
    const item = await getPushTokenOwner(user);
    item.fcmTokens = (item.fcmTokens || []).map((itm) => {
      if (itm.deviceId.toString() === deviceId) {
        itm.token = token;
        data = itm;
      }
      return itm;
    });

    if (!data) {
      return res.message(`Token item not found`, 409);
    }

    await item.save();
    return res.data({ token: data }, 'Token updated');
  } catch (e) {
    return next(e);
  }
};

/**
 * Support POST request
 *
 * @param req
 * @param res
 * @param next
 * @returns {Promise<*>}
 */
exports.removeFCMToken = async (req, res, next) => {
  try {
    const {
      params: { id: deviceId },
      user,
    } = req;

    const item = await getPushTokenOwner(user);
    item.fcmTokens = (item.fcmTokens || []).filter(
      (itm) => itm.deviceId.toString() !== deviceId
    );

    await item.save();
    return res.message('Token removed');
  } catch (e) {
    return next(e);
  }
};

/**
 * Support POST request
 *
 * @param req
 * @param res
 * @param next
 * @returns {Promise<*>}
 */
exports.sendNotification = async (req, res, next) => {
  try {
    const {
      body: { userList, title, description },
    } = req;

    const users = (await Service.getByData({ _id: { $in: userList } })) || [];

    const noteData = {};

    users.forEach((item) => {
      if (item.fcmTokens?.length) {
        noteData[item._id.toString()] = {
          title,
          body: description,
          data: { activityType: 'ADMIN_BROADCAST' },
        };
      }
    });

    await CustomNotification.sendNotificationToUsers(noteData);

    return res.message('sent message');
  } catch (e) {
    return next(e);
  }
};

exports.deleteAccount = async (req, res, next) => {
  try {
    const { user } = req;

    const otpVerificationToken = await MailHelper.sendOTP(
      'delete-account',
      { userId: user._id },
      user.email
    );

    return res.status(200).json({
      code: 200,
      resCode: 'SENT_MAIL',
      success: true,
      data: { otpVerificationToken, sentMail: true },
      error: null,
      message: 'Verification mail has been sent to your given email',
    });

    return res.message('sent message');
  } catch (e) {
    return next(e);
  }
};

/**
 * Admin send notification to all users/vendors/customers
 * Support POST request
 *
 * @param req
 * @param res
 * @param next
 * @returns {Promise<*>}
 */
exports.adminSendNotification = async (req, res, next) => {
  try {
    const {
      body: { recipientType, title, description },
      user,
    } = req;

    let query = { verified: true, inactive: false };

    if (recipientType === 'ALL_VENDORS') {
      query.userType = 'VENDOR';
      query.requestStatus = 'APPROVED';
    } else if (recipientType === 'ALL_CUSTOMERS') {
      query.userType = 'CUSTOMER';
    } else if (recipientType === 'ALL_USERS') {
      query.userType = { $in: ['VENDOR', 'CUSTOMER'] };
    }

    const users = await Service.getByData(query, { lean: true });

    const noteData = {};
    const recipientIds = [];
    users.forEach((item) => {
      recipientIds.push(item._id);
      if (item.fcmTokens?.length) {
        noteData[item._id.toString()] = {
          title,
          body: description,
        };
      }
    });

    if (!Object.keys(noteData).length) {
      return res.message(
        'No registered devices were found for the selected recipients.',
        422
      );
    }

    const delivery = await CustomNotification.sendNotificationToUsers(noteData);

    if (!delivery.sent) {
      const configurationFailure = delivery.failureCodes.some((code) =>
        [
          'messaging/credentials-not-configured',
          'messaging/credentials-not-found',
          'messaging/credentials-invalid',
          'messaging/credentials-project-mismatch',
          'messaging/mismatched-credential',
          'messaging/authentication-error',
        ].includes(code)
      );

      return res.message(
        configurationFailure
          ? `${
              recipientType === 'ALL_VENDORS' ? 'Vendor' : 'Selected'
            } push notifications are not configured correctly on the backend.`
          : 'The notification could not be delivered to any registered device.',
        502
      );
    }

    await AdminNotificationService.create({
      title,
      description,
      recipientType,
      sentBy: user._id,
      sentTo: recipientIds,
    });

    return res.data(
      {
        attempted: delivery.attempted,
        delivered: delivery.sent,
        failed: delivery.failed,
        stale: delivery.stale,
      },
      delivery.failed || delivery.stale
        ? 'Notification sent to available registered devices.'
        : 'Notification sent successfully'
    );
  } catch (e) {
    return next(e);
  }
};

/**
 * Admin get notification list
 * Support GET request
 *
 * @param req
 * @param res
 * @param next
 * @returns {Promise<*>}
 */
exports.adminNotificationList = async (req, res, next) => {
  try {
    const {
      query: { limit = 10, page = 1, search },
    } = req;

    let query = {};
    if (search && search.trim()) {
      query = {
        $or: [
          { title: { $regex: search.trim(), $options: 'i' } },
          { description: { $regex: search.trim(), $options: 'i' } },
        ],
      };
    }

    const data = await AdminNotificationService.getByData(query, {
      paging: { limit, page },
      lean: true,
      sort: { createdAt: -1 },
      populate: { path: 'sentBy', select: 'firstName lastName email' },
    });

    const total = await AdminNotificationService.getCount(query);
    return res.data(
      {
        notificationList: data,
        total,
        page,
        totalPages: total < limit ? 1 : Math.ceil(total / limit),
      },
      'Admin notifications'
    );
  } catch (e) {
    console.log("e,",e);
    return next(e);
  }
};
