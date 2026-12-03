const assert = require('assert');
const CyberSourcePaymentHelper = require('./cybersource-payment-helper');

const originalEnvironment = {
  CYBERSOURCE_ENVIRONMENT: process.env.CYBERSOURCE_ENVIRONMENT,
  CYBERSOURCE_TTP_ENV: process.env.CYBERSOURCE_TTP_ENV,
  CYBERSOURCE_TTP_MERCHANT_ID: process.env.CYBERSOURCE_TTP_MERCHANT_ID,
  CYBERSOURCE_TTP_ENABLED: process.env.CYBERSOURCE_TTP_ENABLED,
  CYBERSOURCE_MERCHANT_ID: process.env.CYBERSOURCE_MERCHANT_ID,
  CYBERSOURCE_REST_KEY_ID: process.env.CYBERSOURCE_REST_KEY_ID,
  CYBERSOURCE_REST_SHARED_SECRET: process.env.CYBERSOURCE_REST_SHARED_SECRET,
};

process.env.CYBERSOURCE_ENVIRONMENT = 'sandbox';
process.env.CYBERSOURCE_MERCHANT_ID = 'test-merchant';
process.env.CYBERSOURCE_REST_KEY_ID = 'test-key';
process.env.CYBERSOURCE_REST_SHARED_SECRET = 'test-secret';
process.env.CYBERSOURCE_TTP_ENABLED = 'true';

const sdkWithTransaction = (transaction) => ({
  TransactionDetailsApi: class TransactionDetailsApi {
    getTransaction(transactionId, callback) {
      callback(null, { ...transaction, id: transactionId });
    }
  },
});

const sdkWithSearchResults = (transactions, capture) => ({
  SearchTransactionsApi: class SearchTransactionsApi {
    createSearch(request, callback) {
      capture.request = request;
      callback(null, {
        _embedded: { transactionSummaries: transactions },
      });
    }
  },
});

const restoreEnvironment = () => {
  Object.entries(originalEnvironment).forEach(([key, value]) => {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  });
};

(async () => {
  try {
    const verified = await CyberSourcePaymentHelper.verifyTransaction(
      {
        transactionId: 'txn-123',
        expectedAmount: 125.5,
        expectedCurrency: 'USD',
        expectedReference: 'payment-123',
      },
      {
        sdk: sdkWithTransaction({
          status: 'AUTHORIZED',
          orderInformation: {
            amountDetails: { totalAmount: '125.50', currency: 'USD' },
          },
          clientReferenceInformation: { code: 'payment-123' },
          processorInformation: {
            approvalCode: 'A12345',
            networkTransactionId: 'network-transaction-123',
          },
          pointOfSaleInformation: { terminalId: 'terminal-123' },
          paymentInformation: {
            card: { suffix: '1516', brandName: 'Visa' },
          },
          applicationInformation: { reasonCode: '100' },
          submitTimeUTC: '2026-09-28T23:17:19Z',
        }),
      }
    );
    assert.strictEqual(verified.id, 'txn-123');
    assert.strictEqual(verified.authCode, 'A12345');
    assert.strictEqual(verified.networkTransactionId, 'network-transaction-123');
    assert.strictEqual(verified.terminalId, 'terminal-123');
    assert.strictEqual(verified.accountNumber, 'XXXX1516');
    assert.strictEqual(verified.accountType, 'VISA');
    assert.strictEqual(verified.reasonCode, '100');
    assert.strictEqual(verified.submittedAt, '2026-09-28T23:17:19Z');

    const responseShape =
      CyberSourcePaymentHelper.buildTransactionResponseShape({
        requestId: 'request-id-not-logged',
        authorizationCode: 'authorization-code-not-logged',
        icsRcode: '1',
        icsRflag: 'SOK',
        applications: [
          { displayName: 'Card Authorization', status: 'Success' },
        ],
      });
    assert.strictEqual(responseShape.directFieldPresence.requestId, true);
    assert.strictEqual(responseShape.directFieldPresence.authorizationCode, true);
    assert.strictEqual(responseShape.directFieldPresence.icsRcode, true);
    assert.strictEqual(responseShape.applications[0].name, 'Card Authorization');
    assert.strictEqual(responseShape.applications[0].status, 'Success');
    assert.strictEqual(
      JSON.stringify(responseShape).includes('authorization-code-not-logged'),
      false
    );

    const pendingSettlement = await CyberSourcePaymentHelper.verifyTransaction(
      {
        transactionId: 'txn-pending-settlement',
        expectedAmount: 0.04,
        expectedCurrency: 'USD',
        expectedReference: 'R8a7c298',
      },
      {
        sdk: sdkWithTransaction({
          status: 'PENDING',
          orderInformation: {
            amountDetails: { totalAmount: '0.04', currency: 'USD' },
          },
          clientReferenceInformation: { code: 'R8a7c298' },
          processorInformation: { approvalCode: '701606' },
          applicationInformation: {
            applications: [
              {
                name: 'ics_auth',
                status: 'SUCCESS',
                reasonCode: '100',
                rCode: '1',
                rFlag: 'SOK',
              },
              { name: 'ics_bill', status: 'PENDING' },
            ],
          },
        }),
      }
    );
    assert.strictEqual(pendingSettlement.status, 'PENDING');
    assert.strictEqual(pendingSettlement.reasonCode, '100');
    assert.strictEqual(pendingSettlement.replyFlag, 'SOK');

    const blankAggregateStatus =
      await CyberSourcePaymentHelper.verifyTransaction(
        {
          transactionId: 'txn-blank-aggregate-status',
          expectedAmount: 0.08,
          expectedCurrency: 'USD',
          expectedReference: 'Rblank01',
        },
        {
          sdk: sdkWithTransaction({
            orderInformation: {
              amountDetails: { totalAmount: '0.08', currency: 'USD' },
            },
            clientReferenceInformation: { code: 'Rblank01' },
            processorInformation: { approvalCode: '123456' },
            applicationInformation: {
              applications: [
                {
                  name: 'ics_auth',
                  status: 'SUCCESS',
                  reasonCode: '100',
                  rCode: '1',
                  rFlag: 'SOK',
                },
              ],
            },
          }),
        }
      );
    assert.strictEqual(blankAggregateStatus.status, '');
    assert.strictEqual(blankAggregateStatus.reasonCode, '100');

    await assert.rejects(
      () =>
        CyberSourcePaymentHelper.verifyTransaction(
          {
            transactionId: 'txn-declined-despite-reply-fields',
            expectedAmount: 0.08,
            expectedCurrency: 'USD',
          },
          {
            sdk: sdkWithTransaction({
              status: 'DECLINED',
              orderInformation: {
                amountDetails: { totalAmount: '0.08', currency: 'USD' },
              },
              processorInformation: { approvalCode: '123456' },
              applicationInformation: {
                reasonCode: '100',
                rCode: '1',
                rFlag: 'SOK',
              },
            }),
          }
        ),
      { code: 'CYBERSOURCE_VERIFICATION_FAILED' }
    );

    await assert.rejects(
      () =>
        CyberSourcePaymentHelper.verifyTransaction(
          {
            transactionId: 'txn-unconfirmed-pending',
            expectedAmount: 0.04,
            expectedCurrency: 'USD',
          },
          {
            sdk: sdkWithTransaction({
              status: 'PENDING',
              orderInformation: {
                amountDetails: { totalAmount: '0.04', currency: 'USD' },
              },
              applicationInformation: { reasonCode: '100' },
            }),
          }
        ),
      { code: 'CYBERSOURCE_VERIFICATION_FAILED' }
    );

    await assert.rejects(
      () =>
        CyberSourcePaymentHelper.verifyTransaction(
          { transactionId: 'txn-456', expectedAmount: 20, expectedCurrency: 'USD' },
          {
            sdk: sdkWithTransaction({
              status: 'DECLINED',
              orderInformation: {
                amountDetails: { totalAmount: '20.00', currency: 'USD' },
              },
            }),
          }
        ),
      { code: 'CYBERSOURCE_VERIFICATION_FAILED' }
    );

    const capture = {};
    const searchResults = await CyberSourcePaymentHelper.searchTransactionsByReference(
      'R1234567',
      {
        sdk: sdkWithSearchResults(
          [
            {
              id: 'txn-search-1',
              status: 'AUTHORIZED',
              clientReferenceInformation: { code: 'R1234567' },
              orderInformation: {
                amountDetails: { totalAmount: '25.00', currency: 'USD' },
              },
            },
            {
              id: 'txn-other',
              status: 'AUTHORIZED',
              clientReferenceInformation: { code: 'OTHER' },
            },
          ],
          capture
        ),
      }
    );
    assert.strictEqual(
      capture.request.query,
      'clientReferenceInformation.code:R1234567'
    );
    assert.strictEqual(searchResults.length, 1);
    assert.strictEqual(searchResults[0].id, 'txn-search-1');

    const blankStatusSuccess = CyberSourcePaymentHelper.normalizeTransaction({
      applicationInformation: { applications: [{ name: 'ics_auth', reasonCode: '100' }] },
    });
    assert.strictEqual(CyberSourcePaymentHelper.hasSuccessfulAuthorization(blankStatusSuccess), true);
    assert.strictEqual(CyberSourcePaymentHelper.hasSuccessfulAuthorization({ ...blankStatusSuccess, status: 'DECLINED' }), false);
    assert.strictEqual(CyberSourcePaymentHelper.hasSuccessfulAuthorization(
      CyberSourcePaymentHelper.normalizeTransaction({ applicationInformation: { applications: [{ name: 'ics_bill', reasonCode: '100' }] } })
    ), false);

    await assert.rejects(
      () =>
        CyberSourcePaymentHelper.searchTransactionsByReference('bad reference', {
          sdk: sdkWithSearchResults([], {}),
        }),
      { code: 'CYBERSOURCE_REFERENCE_INVALID' }
    );

    await assert.rejects(
      () =>
        CyberSourcePaymentHelper.verifyTransaction(
          { transactionId: 'txn-789', expectedAmount: 20, expectedCurrency: 'USD' },
          {
            sdk: sdkWithTransaction({
              status: 'AUTHORIZED',
              orderInformation: {
                amountDetails: { totalAmount: '19.99', currency: 'USD' },
              },
            }),
          }
        ),
      { code: 'CYBERSOURCE_VERIFICATION_FAILED' }
    );

    assert.strictEqual(
      CyberSourcePaymentHelper.getConfig().runEnvironment,
      'apitest.cybersource.com'
    );

    process.env.CYBERSOURCE_TTP_ENV = 'sandbox';
    process.env.CYBERSOURCE_TTP_MERCHANT_ID = 'tap-to-pay-merchant';
    assert.strictEqual(
      CyberSourcePaymentHelper.getConfig().merchantID,
      'tap-to-pay-merchant'
    );
    assert.strictEqual(CyberSourcePaymentHelper.tapToPayEnabled(), true);
    console.log('CyberSource payment helper tests passed');
  } finally {
    restoreEnvironment();
  }
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
