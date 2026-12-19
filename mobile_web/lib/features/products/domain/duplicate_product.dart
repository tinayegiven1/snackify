/// A product that looks like another one (from GET /products/duplicates).
class DuplicateProduct {
  const DuplicateProduct({
    required this.id,
    required this.sku,
    required this.name,
    required this.flavour,
    required this.size,
    required this.defaultPrice,
    required this.stockOnHand,
    required this.orderLines,
    required this.pamusikaNames,
    required this.fromPamusika,
  });

  factory DuplicateProduct.fromJson(Map<String, dynamic> json) => DuplicateProduct(
    id: json['id'] as String,
    sku: json['sku'] as String,
    name: json['name'] as String,
    flavour: json['flavour'] as String,
    size: json['size'] as String,
    defaultPrice: json['defaultPrice'] as String,
    stockOnHand: json['stockOnHand'] as int,
    orderLines: json['orderLines'] as int,
    pamusikaNames: (json['pamusikaNames'] as List).cast<String>(),
    fromPamusika: json['fromPamusika'] as bool,
  );

  final String id;
  final String sku;
  final String name;
  final String flavour;
  final String size;
  final String defaultPrice;
  final int stockOnHand;
  final int orderLines;
  final List<String> pamusikaNames;
  final bool fromPamusika;

  String get description => '$name — $flavour — $size';
}
