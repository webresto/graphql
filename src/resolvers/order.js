"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.getNewCart = getNewCart;
const checkExpression_1 = __importDefault(require("@webresto/core/lib/checkExpression"));
const adapters_1 = require("@webresto/core/adapters");
// todo: fix types model instance to {%ModelName%}Record for Order"
const jwt_1 = require("../../lib/jwt");
const graphqlHelper_1 = require("@webresto/graphql/lib/graphqlHelper");
(0, graphqlHelper_1.addToReplaceList)("Order.promotionState", "promotionState: [PromotionState]");
(0, graphqlHelper_1.addToReplaceList)("Order.pickupPoint", "pickupPoint: PickupPoint");
(0, graphqlHelper_1.addToReplaceList)("Order.cookingPoints", `"""The order's kitchens in route order; the first is the one that cooks it."""
  cookingPoints: [Place!]!`);
const graphqlHelper_2 = __importDefault(require("../../lib/graphqlHelper"));
const checkDeviceId_1 = __importDefault(require("../../lib/helper/checkDeviceId"));
const readsOrder_1 = __importDefault(require("../../lib/helper/readsOrder"));
/**
 * Desired order date that has already passed (e.g. a cart left until the next day) is removed,
 * otherwise the client keeps a date that cannot be ordered and offers no time slots for it.
 * order.date is a wall-clock time "YYYY-MM-DD HH:mm[:ss]" in the server timezone.
 * Only for orders that are still being checked out (CART / CHECKOUT); the order is moved back to CART.
 */
async function dropPastOrderDate(order) {
    if (!order.date || !["CART", "CHECKOUT"].includes(order.state))
        return;
    try {
        const tzSetting = await Settings.get("TZ");
        const timeZone = typeof tzSetting === "string" && tzSetting.trim() !== "" ? tzSetting : process.env.TZ;
        if (!timeZone)
            return;
        // sv-SE gives "YYYY-MM-DD HH:mm" — same shape as order.date, so the strings compare directly
        const now = new Date().toLocaleString("sv-SE", {
            timeZone,
            year: "numeric", month: "2-digit", day: "2-digit",
            hour: "2-digit", minute: "2-digit", hourCycle: "h23",
        });
        const orderDate = String(order.date).replace("T", " ").slice(0, 16);
        if (!/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/.test(orderDate) || orderDate >= now)
            return;
        sails.log.info(`GQL > order: drop past date [${order.date}] (now ${now} ${timeZone}) for order ${order.id}`);
        await Order.update({ id: order.id }, { date: null }).fetch();
        if (order.state === "CHECKOUT") {
            await Order.next({ id: order.id }, "CART");
        }
        order.date = null;
    }
    catch (error) {
        sails.log.error(`GQL > order: dropPastOrderDate`, error);
    }
}
let captchaAdapter = adapters_1.Captcha.getAdapter();
/**
 * Build a PromotionCodeResponse from an order after applyPromotionCode ran.
 * Validity is derived from order fields (core does not throw for invalid codes):
 *  - promotionCode != null            -> valid (promotion attached)
 *  - promotionCode == null & code set -> invalid/expired
 *  - no code at all                   -> reset (neutral)
 */
function buildPromotionCodeResponse(order, context) {
    const i18n = (s) => (context?.i18n?.__ ? context.i18n.__(s) : s);
    const codeString = order.promotionCodeString || null;
    const description = order.promotionCodeDescription || null;
    // promotionCode may come populated or as id string; both mean "found"
    const hasPromotion = order.promotionCode !== null && order.promotionCode !== undefined && order.promotionCode !== "";
    let promocodeValid;
    let message;
    if (!codeString) {
        promocodeValid = null;
        message = { title: i18n("Promo code"), type: "info", message: description || i18n("Promo code removed") };
    }
    else if (hasPromotion) {
        promocodeValid = true;
        message = { title: i18n("Promo code applied"), type: "success", message: description || i18n("Promo code applied") };
    }
    else {
        promocodeValid = false;
        message = { title: i18n("Invalid promo code"), type: "error", message: description || i18n("Promo code is expired or not valid") };
    }
    return {
        order,
        promocodeValid,
        promotionCodeString: codeString,
        promotionCodeDescription: description,
        message,
    };
}
graphqlHelper_2.default.addType(`#graphql
  input InputOrderUpdate {
    id: String!
    trifleFrom: Int
    comment: String
    date: String
    """How the customer gets the food: delivery, pickup or dine-in."""
    serviceType: String
    paymentMethodId: String
    promotionCodeString: String
    address: AddressInput
    pickupPoint: String
    """How long the customer will wait, in minutes; null clears it. Needed before the first product when FIELDS_FOR_ORDER_INITIALIZATION names it."""
    maxWaitMinutes: Int
  }
  `);
graphqlHelper_2.default.addType(`#graphql
  """ Result of applying/resetting a promotion code: order + useful info about the code """
  type PromotionCodeResponse {
    order: Order
    """ true — code found and a promotion was attached; false — invalid/expired; null — code was reset """
    promocodeValid: Boolean
    """ the code string the user submitted (echoed back even when invalid) """
    promotionCodeString: String
    """ human-readable description / error text from the order """
    promotionCodeDescription: String
    message: Message
  }
  `);
graphqlHelper_2.default.addType(`#graphql
  """ A receipt of a placed order, kept by the RMS; the fiscal receipt is behind link """
  type Receipt {
    id: String!
    """ the kind in the words of the RMS: a sale, a refund... """
    type: String
    """ ISO 8601 """
    time: String
    cash: Float!
    cashless: Float!
    link: String
  }
  `);
exports.default = {
    Query: {
        orderReceipts: {
            def: `#graphql
      """ The receipts of a placed order, asked of the RMS now: none yet, no RMS, or another's order - an empty list """
      orderReceipts(orderId: String!): [Receipt!]!`,
            fn: async function (parent, args, context) {
                const order = await Order.findOne({ id: args.orderId });
                if (!order || !(await (0, readsOrder_1.default)(order, context)))
                    return [];
                try {
                    return await (await adapters_1.Adapter.getRMSAdapter()).orderReceipts(order);
                }
                catch (error) {
                    sails.log.warn(`GQL > [orderReceipts] ${args.orderId}: ${error instanceof Error ? error.message : error}`);
                    return [];
                }
            },
        },
        orders: {
            def: `#graphql
      """ Returns multiple orders by array of orderIds: those of this device or of the signed-in account """
      orders(orderIds: [String!]!): [Order!]!`,
            fn: async function (parent, args, context) {
                try {
                    const found = await Order.find({ id: args.orderIds });
                    const own = [];
                    for (const o of found)
                        if (await (0, readsOrder_1.default)(o, context))
                            own.push(o);
                    const populated = await Promise.all(own.map((o) => Order.populate(o.id)));
                    return populated;
                }
                catch (error) {
                    sails.log.error(`GQL > [orders]`, error, args);
                    throw error;
                }
            },
        },
        order: {
            def: `#graphql
      """ by orderId - the order, or a new cart of that id (the storefront keeps the id of its cart); no id - a new cart; by shortId or orderNumber - the order, or null. Only an order of this device or of the signed-in account: another's is as none (by orderId - a new cart of a new id) """
      order(orderId: String, shortId: String, orderNumber: String): Order`,
            fn: async function (parent, args, context) {
                try {
                    let order;
                    let criteria = {};
                    if (args.orderNumber) {
                        criteria["rmsOrderNumber"] = args.orderNumber;
                        criteria["sort"] = "createdAt DESC";
                    }
                    else if (args.orderId) {
                        criteria["id"] = args.orderId;
                    }
                    else if (args.shortId) {
                        criteria["shortId"] = args.shortId;
                    }
                    if (Object.keys(criteria).length !== 0) {
                        order = (await Order.find(criteria))[0];
                    }
                    // another device's or account's order is as none: its link opened elsewhere shows nothing
                    const another = !!order && !(await (0, readsOrder_1.default)(order, context));
                    if (another)
                        order = undefined;
                    if (!order) {
                        // A short id or a number names an order somebody has placed (its page, a link of a
                        // payment): one that is not there is not found - not a fresh cart of a random id.
                        if (!args.orderId && (args.shortId || args.orderNumber))
                            return null;
                        sails.log.error("GQL > order resolver error: ", `order with id ${args.orderId} ${another ? "is another's" : "not found"}. Trying make new cart.`);
                        // the id of another's order is taken: the new cart gets its own
                        order = await getNewCart(context, another ? undefined : args.orderId);
                    }
                    await dropPastOrderDate(order);
                    let fullOrder = await Order.populate(order.id);
                    emitter.emit("http-api:before-response-order", fullOrder);
                    return fullOrder;
                }
                catch (error) {
                    sails.log.error(`GQL > [order]`, error, args);
                    throw error;
                }
            },
        },
    },
    Mutation: {
        orderAddDish: {
            def: "orderAddDish(orderId: String, dishId: String, amount: Int, modifiers: Json, comment: String, from: String, replace: Boolean, orderDishId: Int): Order",
            fn: async function (parent, args, context) {
                try {
                    let order;
                    if (args.modifiers) {
                        args.modifiers.forEach((modifier) => {
                            if (modifier.amount === undefined || modifier.id === undefined) {
                                const error = `modifier required (amount, id) for dish: ${args.dishId} current values: id: ${modifier.id}, amount: ${modifier.amount}`;
                                sails.log.error(`GQL > orderAddDish:`, error);
                                throw new Error(error);
                            }
                        });
                    }
                    if (args.orderId)
                        order = await Order.findOne({ id: args.orderId });
                    if (!order) {
                        sails.log.warn("GQL > orderAddDish: ", `order with id ${args.orderId} not found. Trying make new cart.`);
                        order = await getNewCart(context, args.orderId);
                    }
                    const dish = await Dish.findOne({ id: args.dishId });
                    if (!dish && !args.replace)
                        throw `dish with id ${args.dishId} not found`;
                    if (dish && (0, checkExpression_1.default)(dish) === "promo") {
                        let additionalInfo;
                        try {
                            additionalInfo = JSON.parse(dish.additionalInfo);
                        }
                        catch (e) { }
                        if (additionalInfo && additionalInfo.defaultOrderDish) {
                            // The dish is exempt and may go into any cart
                        }
                        else {
                            const error = `"${dish.name}" not promo item`;
                            sails.log.error(`GQL > orderAddDish`, error);
                            throw new Error(error);
                        }
                    }
                    await Order.addDish(order.id, args.dishId, args.amount, args.modifiers === undefined ? [] : args.modifiers, args.comment, 'user', args.replace, args.orderDishId);
                    // No second countCart: the model method already counted the basket, and
                    // a recount would clear `message` — what that count removed — before
                    // the customer sees it.
                    let fullOrder = await Order.populate(order.id);
                    await emitter.emit("http-api:before-response-order-add-dish", fullOrder);
                    return fullOrder;
                }
                catch (error) {
                    sails.log.error(`GQL > [orderAddDish]`, error, args);
                    throw error;
                }
            },
        },
        orderReplaceDish: {
            def: "orderReplaceDish(orderId: String!, orderDishId: Int!, amount: Int, modifiers: Json, comment: String, from: String): Order",
            fn: async (parent, args, context) => {
                try {
                    let order;
                    if (args.orderId)
                        order = await Order.findOne({ id: args.orderId });
                    if (!order) {
                        sails.log.warn("GQL > orderAddDish: ", `order with id ${args.orderId} not found. Trying make new cart.`);
                        order = await getNewCart(context, args.orderId);
                    }
                    if (order.paid || Order.isOrderedState(order.state)) {
                        order = await getNewCart();
                    }
                    try {
                        await Order.addDish(order.id, args.dishId, args.amount, args.modifiers === undefined ? [] : args.modifiers, args.comment, args.from, args.replace, args.orderDishId);
                    }
                    catch (error) {
                        throw error;
                    }
                    // No second countCart: the model method already counted the basket, and
                    // a recount would clear `message` — what that count removed — before
                    // the customer sees it.
                    let fullOrder = await Order.populate(order.id);
                    await emitter.emit("http-api:before-response-order-replace-dish", fullOrder);
                    return fullOrder;
                }
                catch (error) {
                    sails.log.error(`GQL > [orderReplaceDish]`, error, args);
                    throw error;
                }
            },
        },
        orderRemoveDish: {
            def: "orderRemoveDish(id: String!, orderDishId: Int!, amount: Int): Order",
            fn: async function (parent, args, context) {
                try {
                    let order;
                    order = await Order.findOne({ id: args.id });
                    if (!order) {
                        sails.log.warn("GQL > orderAddDish: ", `order with id ${args.orderId} not found. Trying make new cart.`);
                        order = await getNewCart(context, args.orderId);
                    }
                    if (order.paid || Order.isOrderedState(order.state)) {
                        order = await getNewCart();
                    }
                    const orderDish = await OrderDish.findOne({ id: args.orderDishId });
                    try {
                        await Order.removeDish(order.id, orderDish, args.amount, false);
                    }
                    catch (error) {
                        throw error;
                    }
                    // No second countCart: the model method already counted the basket, and
                    // a recount would clear `message` — what that count removed — before
                    // the customer sees it.
                    let fullOrder = await Order.populate(order.id);
                    await emitter.emit("http-api:before-response-order-remove-dish", fullOrder);
                    return fullOrder;
                }
                catch (error) {
                    sails.log.error(`GQL > [orderRemoveDish]`, error, args);
                    throw error;
                }
            },
        },
        orderSetDishAmount: {
            def: "orderSetDishAmount(id: String, orderDishId: Int, amount: Int): Order",
            fn: async function (parent, args, context) {
                try {
                    let order;
                    order = await Order.findOne(args.id);
                    if (!order) {
                        sails.log.warn("GQL > orderAddDish: ", `order with id ${args.orderId} not found. Trying make new cart.`);
                        order = await getNewCart(context, args.orderId);
                    }
                    if (order.paid || Order.isOrderedState(order.state)) {
                        order = await getNewCart();
                    }
                    let dish = await OrderDish.findOne(args.orderDishId).populate("dish");
                    if (!dish) {
                        const error = `OrderDish with id ${args.orderDishId} not found`;
                        sails.log.error(`GQL > orderSetDishAmount`, error);
                        throw new Error(error);
                    }
                    if (!dish.dish) {
                        const error = `Dish in OrderDish with id ${args.orderDishId} not found`;
                        sails.log.error(`GQL > orderSetDishAmount`, error);
                        throw new Error(error);
                    }
                    try {
                        await Order.setCount(order.id, dish, args.amount);
                    }
                    catch (error) {
                        throw error;
                    }
                    // No second countCart: the model method already counted the basket, and
                    // a recount would clear `message` — what that count removed — before
                    // the customer sees it.
                    let fullOrder = await Order.populate(order.id);
                    await emitter.emit("http-api:before-response-order-set-dish-amount", fullOrder);
                    return fullOrder;
                }
                catch (error) {
                    sails.log.error(`GQL > [orderSetDishAmount]`, error, args);
                    throw error;
                }
            },
        },
        orderSetDishComment: {
            def: "orderSetDishComment(id: String, orderDishId: Int, comment: String): Order",
            fn: async function (parent, args, context) {
                try {
                    let order;
                    const data = args;
                    const orderId = data.orderId;
                    const comment = data.comment || "";
                    const dishId = data.dishId;
                    if (!dishId) {
                        const error = "dishId is required";
                        sails.log.error(`GQL > orderSetDishComment`, error);
                        throw new Error(error);
                    }
                    order = await Order.findOne(orderId);
                    if (!order) {
                        sails.log.warn("GQL > orderAddDish: ", `order with id ${args.orderId} not found. Trying make new cart.`);
                        order = await getNewCart(context, args.orderId);
                    }
                    if (order.paid || Order.isOrderedState(order.state)) {
                        order = await getNewCart();
                    }
                    const dish = await OrderDish.findOne({ id: dishId }).populate("dish");
                    if (!dish) {
                        const error = `Dish with id ${dishId} not found`;
                        sails.log.error(`GQL > orderSetDishComment`, error);
                        throw new Error(error);
                    }
                    await order.setComment(dish, comment);
                    await Order.countCart({ id: order.id });
                    let fullOrder = await Order.populate(order.id);
                    await emitter.emit("http-api:before-response-order-set-dish-comment", fullOrder);
                    return fullOrder;
                }
                catch (error) {
                    sails.log.error(`GQL > [orderSetDishComment]`, error, args);
                    throw error;
                }
            },
        },
        orderUpdate: {
            def: '"""allowed only for trifleFrom, address, pickUpPoint """ orderUpdate(order: InputOrderUpdate): Order',
            fn: async function (parent, args, context) {
                try {
                    let order = args.order;
                    if (!order.id)
                        throw "order.id field is required";
                    let _order = await Order.findOne(order.id);
                    if (['NEW', 'CART', 'CHECKOUT', 'PAYMENT'].includes(_order.state) !== true) {
                        throw `Order in state [${order.state}] update not allowed`;
                    }
                    let orderToCartState = false;
                    if (Object.keys(order).length === 1) {
                        throw `no passed updates`;
                    }
                    const orderUpd = {};
                    // An explicit null clears the field: the storefront drops the address
                    // and the point when the customer switches city, since neither belongs
                    // to the new one. An omitted field is left alone.
                    if (order.address !== undefined) {
                        orderUpd['address'] = order.address;
                        orderToCartState = true;
                    }
                    if (order.pickupPoint !== undefined) {
                        orderUpd['pickupPoint'] = order.pickupPoint;
                        orderToCartState = true;
                    }
                    if (order.trifleFrom) {
                        orderUpd['trifleFrom'] = order.trifleFrom;
                    }
                    // an empty comment clears it: the customer erased the text
                    if (order.comment !== undefined) {
                        orderUpd['comment'] = order.comment || "";
                    }
                    // The time is given the moment the customer picks it, so the kitchen
                    // working then takes the cart; null - as soon as possible again.
                    if (order.date !== undefined) {
                        orderUpd['date'] = order.date;
                        orderToCartState = true;
                    }
                    if (order.maxWaitMinutes !== undefined) {
                        orderUpd['maxWaitMinutes'] = order.maxWaitMinutes;
                        orderToCartState = true;
                    }
                    if (order.serviceType !== undefined) {
                        orderUpd['serviceType'] = order.serviceType;
                        orderToCartState = true;
                    }
                    if (order.paymentMethodId) {
                        orderUpd['paymentMethodId'] = order.paymentMethodId;
                        orderToCartState = true;
                    }
                    if (order.promotionCodeString || order.promotionCodeString === "") {
                        await Order.applyPromotionCode({ id: order.id }, order.promotionCodeString);
                        delete order.promotionCodeString;
                    }
                    if (Object.keys(order).length > 1) {
                        await Order.update({ id: order.id }, orderUpd).fetch();
                    }
                    // TODO: Need move logic update in Order Model
                    if (orderToCartState && order.state !== "NEW") {
                        await Order.next({ id: order.id }, "CART");
                    }
                    await Order.countCart({ id: order.id });
                    let fullOrder = await Order.populate(order.id);
                    await emitter.emit("http-api:before-response-order-update", fullOrder);
                    return fullOrder;
                }
                catch (error) {
                    sails.log.error(`GQL > [orderUpdate]`, error, args);
                    throw error;
                }
            },
        },
        orderClone: {
            def: 'orderClone(orderId: String!): Order',
            fn: async function (parent, args, context) {
                try {
                    let orderId = args.orderId;
                    // the order "Repeat" takes or the snapshot of a shared cart: another's is not found
                    const source = await Order.findOne({ id: orderId });
                    if (!source || !(await (0, readsOrder_1.default)(source, context)))
                        throw `Order with orderId ${orderId} not found`;
                    let newcart = await Order.clone({ id: orderId });
                    let fullOrder = await Order.populate({ id: newcart.id });
                    emitter.emit("http-api:before-response-order-update", fullOrder);
                    return fullOrder;
                }
                catch (error) {
                    sails.log.error(`GQL > [orderPromocodeApply]`, error, args);
                    throw error;
                }
            },
        },
        orderShare: {
            def: `#graphql
      """ A snapshot of the lines of the order for a link ("share the cart"): a new order with only the lines the customer added - no customer, no address; returns its shortId, the receiver reads it by order(shortId) """
      orderShare(orderId: String!): String!`,
            fn: async function (parent, args, context) {
                try {
                    // only the cart of this device or account is shared: another's is not found
                    const source = await Order.findOne({ id: args.orderId });
                    if (!source || !(await (0, readsOrder_1.default)(source, context)))
                        throw `Order with orderId ${args.orderId} not found`;
                    const snapshot = await Order.share({ id: args.orderId });
                    return snapshot.shortId;
                }
                catch (error) {
                    sails.log.error(`GQL > [orderShare]`, error, args);
                    throw error;
                }
            },
        },
        orderPromocodeApply: {
            def: `#graphql
      orderPromocodeApply(
        orderId: String!,
        promocode: String!,
        "Solved captcha for label 'orderPromocodeApply:%orderId%:%promocode%'"
        captcha: Captcha!
      ): PromotionCodeResponse`,
            fn: async function (parent, args, context) {
                try {
                    let orderId = args.orderId;
                    let promocode = args.promocode;
                    if (!(await captchaAdapter).check(args.captcha, `orderPromocodeApply:${orderId}:${promocode}`)) {
                        throw `bad captcha`;
                    }
                    await Order.applyPromotionCode({ id: orderId }, promocode);
                    let fullOrder = await Order.populate({ id: orderId });
                    emitter.emit("http-api:before-response-order-update", fullOrder);
                    return buildPromotionCodeResponse(fullOrder, context);
                }
                catch (error) {
                    sails.log.error(`GQL > [orderPromocodeApply]`, error, args);
                    throw error;
                }
            },
        },
        orderPromocodeReset: {
            def: 'orderPromocodeReset(orderId: String!): PromotionCodeResponse',
            fn: async function (parent, args, context) {
                try {
                    let orderId = args.orderId;
                    let promocode = null;
                    await Order.applyPromotionCode({ id: orderId }, promocode);
                    let fullOrder = await Order.populate({ id: orderId });
                    emitter.emit("http-api:before-response-order-update", fullOrder);
                    return buildPromotionCodeResponse(fullOrder, context);
                }
                catch (error) {
                    sails.log.error(`GQL > [orderPromocodeReset]`, error, args);
                    throw error;
                }
            },
        },
    },
};
// Generate new cart
async function getNewCart(context, orderId) {
    try {
        (0, checkDeviceId_1.default)(context);
        let userId = null;
        try {
            if (context && context.connectionParams.authorization) {
                userId = (await jwt_1.JWTAuth.verify(context.connectionParams.authorization)).userId;
            }
        }
        catch (error) {
            // the session is over (JWTAuth.verify): the cart is a guest's
            sails.log.debug(`GQL > getNewCart: no account by the token:`, error);
        }
        let order;
        let initOrder = {};
        // Pass oredrId from frontend
        if (orderId)
            initOrder["id"] = orderId;
        if (userId)
            initOrder["user"] = userId;
        initOrder.deviceId = context.connectionParams.deviceId;
        emitter.emit("http-api:init-newcart", initOrder);
        order = await Order.create(initOrder).fetch();
        await emitter.emit("http-api:create-newcart", order);
        return order;
    }
    catch (error) {
        sails.log.error(`GQL > getNewCart`, error);
        throw error;
    }
}
