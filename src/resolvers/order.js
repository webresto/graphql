"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
const checkExpression_1 = require("@webresto/core/libs/checkExpression");
const adapters_1 = require("@webresto/core/adapters");
// todo: fix types model instance to {%ModelName%}Record for Order"
const jwt_1 = require("../../lib/jwt");
const graphqlHelper_1 = require("@webresto/graphql/lib/graphqlHelper");
(0, graphqlHelper_1.addToReplaceList)("Order.promotionState", "promotionState: [PromotionState]");
(0, graphqlHelper_1.addToReplaceList)("Order.pickupPoint", "pickupPoint: PickupPoint");
const graphqlHelper_2 = require("../../lib/graphqlHelper");
const checkDeviceId_1 = require("../../lib/helper/checkDeviceId");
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
    selfService: Boolean
    paymentMethodId: String
    promotionCodeString: String
    address: AddressInput
    pickupPoint: String
    """Number of persons (cutlery sets); 0 or null clears it"""
    personsCount: Int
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
exports.default = {
    Query: {
        orders: {
            def: `#graphql
      """ Returns multiple orders by array of orderIds """
      orders(orderIds: [String!]!): [Order!]!`,
            fn: async function (parent, args, context) {
                try {
                    const found = await Order.find({ id: args.orderIds });
                    const populated = await Promise.all(found.map((o) => Order.populate(o.id)));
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
      """ if orderId is not set, a new cart will be returned """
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
                    if (!order) {
                        sails.log.error("GQL > order resolver error: ", `order with id ${args.orderId}  not found. Trying make new cart.`);
                        order = await getNewCart(context, args.orderId);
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
                            // Исключение на товар в каждую корзину
                        }
                        else {
                            const error = `"${dish.name}" not promo item`;
                            sails.log.error(`GQL > orderAddDish`, error);
                            throw new Error(error);
                        }
                    }
                    await Order.addDish(order.id, args.dishId, args.amount, args.modifiers === undefined ? [] : args.modifiers, args.comment, 'user', args.replace, args.orderDishId);
                    await Order.countCart({ id: order.id });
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
                    await Order.countCart({ id: order.id });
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
                    await Order.countCart({ id: order.id });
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
                    await Order.countCart({ id: order.id });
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
                    if (order.address) {
                        orderUpd['address'] = order.address;
                        orderToCartState = true;
                    }
                    if (order.pickupPoint) {
                        orderUpd['pickupPoint'] = order.pickupPoint;
                        orderToCartState = true;
                    }
                    if (order.trifleFrom) {
                        orderUpd['trifleFrom'] = order.trifleFrom;
                    }
                    if (order.comment) {
                        orderUpd['comment'] = order.comment;
                    }
                    if (order.date) {
                        orderUpd['date'] = order.date;
                        orderToCartState = true;
                    }
                    if (order.selfService !== undefined) {
                        orderUpd['selfService'] = order.selfService;
                        orderToCartState = true;
                    }
                    if (order.paymentMethodId) {
                        orderUpd['paymentMethodId'] = order.paymentMethodId;
                        orderToCartState = true;
                    }
                    // Persons (cutlery sets) do not change the cart, the order keeps its state
                    if (order.personsCount !== undefined) {
                        if (order.personsCount !== null && order.personsCount < 0) {
                            throw `personsCount must not be negative`;
                        }
                        orderUpd['personsCount'] = order.personsCount ? String(order.personsCount) : "";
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
            sails.log.error(`GQL > getNewCart JWT verify error:`, error);
        }
        /**
         * @setting: REQUIRE_AUTH_FOR_CART - deliberately NOT enforced here.
         *
         * The flag guards what the CUSTOMER puts in a cart, not the existence of the cart. Creating
         * the row is the storefront asking for an `orderId` to work against, and the server fills it
         * itself (ORDER_INIT_PRODUCT_ID); refusing that turned the very first query of an anonymous
         * SPA — `order` without an orderId — into a GraphQL error on every page load
         * (review2 §4.3, require-auth-for-cart.md §5.1).
         *
         * The barrier lives one step later and in core, where every integration passes:
         * `Order.addDish(addedBy: "user")`, `Order.doCart` for a customer-started cart, and
         * `Order.check` for checkout. The client learns it is coming from
         * `restrictions.requireAuthForCart` and shows the login screen before the first dish —
         * formatError (src/graphql.ts) drops `extensions`, so there is no error code to branch on
         * and the message text is not a contract.
         */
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
