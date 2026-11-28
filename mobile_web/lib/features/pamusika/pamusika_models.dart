/// Orders from Pamusika (the groceries app): its businesses order through Snackify, and the
/// Head Office's approved cost goes back to Pamusika as the business's bill.
library;

double _number(Object? value) => value is num ? value.toDouble() : double.parse('$value');

/// Shows 3 rather than 3.0, and 2.5 as it is.
String formatQuantity(double qty) =>
    qty == qty.roundToDouble() ? qty.toStringAsFixed(0) : qty.toString();

/// One product line of a Pamusika order, in Pamusika's own words.
class PamusikaItem {
  const PamusikaItem({
    required this.productName,
    required this.qty,
    required this.unit,
    required this.recommendedPrice,
    required this.matched,
  });

  factory PamusikaItem.fromJson(Map<String, dynamic> json) => PamusikaItem(
    productName: json['productName'] as String,
    qty: _number(json['qty']),
    unit: json['unit'] as String? ?? '',
    recommendedPrice: json['recommendedPrice'] == null ? null : _number(json['recommendedPrice']),
    matched: json['matched'] as bool? ?? false,
  );

  final String productName;
  final double qty;
  final String unit;
  final double? recommendedPrice;

  /// A Snackify product is matched to this name and unit.
  final bool matched;

  String get label => '${formatQuantity(qty)}${unit.isEmpty ? '' : ' $unit'} $productName';
}

/// An order still waiting for its products to be matched.
class WaitingPamusikaOrder {
  const WaitingPamusikaOrder({
    required this.pamusikaOrderId,
    required this.businessName,
    required this.orderedAt,
    required this.note,
    required this.items,
  });

  factory WaitingPamusikaOrder.fromJson(Map<String, dynamic> json) => WaitingPamusikaOrder(
    pamusikaOrderId: json['pamusikaOrderId'] as String,
    businessName: json['businessName'] as String,
    orderedAt: DateTime.parse(json['orderedAt'] as String),
    note: json['note'] as String?,
    items: [
      for (final item in json['items'] as List) PamusikaItem.fromJson(item as Map<String, dynamic>),
    ],
  );

  final String pamusikaOrderId;
  final String businessName;
  final DateTime orderedAt;
  final String? note;
  final List<PamusikaItem> items;
}

/// A Pamusika product name and unit no Snackify product is matched to yet.
class UnmatchedProduct {
  const UnmatchedProduct({required this.productName, required this.unit, required this.orders});

  factory UnmatchedProduct.fromJson(Map<String, dynamic> json) => UnmatchedProduct(
    productName: json['productName'] as String,
    unit: json['unit'] as String? ?? '',
    orders: json['orders'] as int,
  );

  final String productName;
  final String unit;

  /// How many waiting orders use it.
  final int orders;
}

/// An approved order whose bill Pamusika has not accepted yet.
class UnsentBill {
  const UnsentBill({
    required this.orderId,
    required this.orderNumber,
    required this.businessName,
    required this.failed,
    required this.error,
  });

  factory UnsentBill.fromJson(Map<String, dynamic> json) => UnsentBill(
    orderId: json['orderId'] as String,
    orderNumber: json['orderNumber'] as String,
    businessName: json['businessName'] as String,
    failed: json['billStatus'] == 'FAILED',
    error: json['billError'] as String?,
  );

  final String orderId;
  final String orderNumber;
  final String businessName;
  final bool failed;
  final String? error;
}

class PamusikaStatus {
  const PamusikaStatus({
    required this.configured,
    required this.lastSyncAt,
    required this.lastSyncError,
    required this.waiting,
    required this.unmatched,
    required this.unsentBills,
  });

  factory PamusikaStatus.fromJson(Map<String, dynamic> json) => PamusikaStatus(
    configured: json['configured'] as bool,
    lastSyncAt: json['lastSyncAt'] == null ? null : DateTime.parse(json['lastSyncAt'] as String),
    lastSyncError: json['lastSyncError'] as String?,
    waiting: [
      for (final order in json['waiting'] as List)
        WaitingPamusikaOrder.fromJson(order as Map<String, dynamic>),
    ],
    unmatched: [
      for (final product in json['unmatched'] as List)
        UnmatchedProduct.fromJson(product as Map<String, dynamic>),
    ],
    unsentBills: [
      for (final bill in json['unsentBills'] as List)
        UnsentBill.fromJson(bill as Map<String, dynamic>),
    ],
  );

  /// False when the server has no Pamusika keys: nothing is fetched or sent.
  final bool configured;
  final DateTime? lastSyncAt;
  final String? lastSyncError;
  final List<WaitingPamusikaOrder> waiting;
  final List<UnmatchedProduct> unmatched;
  final List<UnsentBill> unsentBills;

  /// Things that need someone at the Head Office.
  int get needsAttention => unmatched.length + unsentBills.where((bill) => bill.failed).length;
}

/// Where an order came from Pamusika, and whether its bill went back.
class PamusikaLink {
  const PamusikaLink({
    required this.businessName,
    required this.billStatus,
    required this.billTotal,
    required this.billError,
    required this.billSentAt,
  });

  static PamusikaLink? maybe(Object? json) {
    if (json is! Map<String, dynamic>) return null;
    return PamusikaLink(
      businessName: json['businessName'] as String,
      billStatus: json['billStatus'] as String,
      billTotal: json['billTotal'] as String?,
      billError: json['billError'] as String?,
      billSentAt: json['billSentAt'] == null ? null : DateTime.parse(json['billSentAt'] as String),
    );
  }

  final String businessName;

  /// NOT_DUE (until approved), PENDING, SENT or FAILED.
  final String billStatus;
  final String? billTotal;
  final String? billError;
  final DateTime? billSentAt;

  bool get billSent => billStatus == 'SENT';
  bool get billFailed => billStatus == 'FAILED';
  bool get billDue => billStatus == 'PENDING' || billStatus == 'FAILED';
}
