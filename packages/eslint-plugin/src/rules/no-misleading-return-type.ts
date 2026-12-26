import type { TSESLint, TSESTree } from '@typescript-eslint/utils';

import { AST_NODE_TYPES } from '@typescript-eslint/utils';
import * as tsutils from 'ts-api-utils';
import * as ts from 'typescript';

import {
  createRule,
  defineRuleListener,
  findFirstResult,
  getConstrainedTypeAtLocation,
  getParserServices,
  getStaticMemberAccessValue,
  getTypeOfPropertyOfName,
  hasOverloadSignatures,
  isNullableType,
  isPromiseLike,
  isPropertyReadonlyInType,
  isSymbolFromDefaultLibrary,
  isTypeAnyType,
  isTypeNeverType,
  isTypeUnknownType,
  walkStatements,
} from '../util';

type FunctionNode =
  | TSESTree.ArrowFunctionExpression
  | TSESTree.FunctionDeclaration
  | TSESTree.FunctionExpression;

type ClassMemberDeclaration =
  | ts.GetAccessorDeclaration
  | ts.MethodDeclaration
  | ts.PropertyDeclaration
  | ts.SetAccessorDeclaration;

/** A type written inside a return type, such as the element type of `T[]`. */
interface TypeComponent {
  /** Whether the callers of the function can assign a value to it. */
  isWritable?: boolean;
  /** Reads the same position of a returned type, if the type has one. */
  read: (type: ts.Type) => ts.Type | ts.Type[] | undefined;
  typeNode: TSESTree.TypeNode;
}

/**
 * Tells whether TypeScript would keep a returned literal type if it inferred
 * the return type, instead of widening it as it widens `'a'` to `string`.
 */
type LiteralTest = (type: ts.Type, typeNode: TSESTree.TypeNode) => boolean;

interface LiteralTests {
  dependsOnReturnType: boolean;
  /** For a type inside the return type, such as an array element type. */
  nested: LiteralTest;
  /** For the type that the function returns. */
  returned: LiteralTest;
}

export type Options = [
  {
    checkWiderTypes?: boolean;
  },
];

export type MessageIds = 'unnecessaryType' | 'widerType';

export default createRule<Options, MessageIds>({
  name: 'no-misleading-return-type',
  meta: {
    type: 'suggestion',
    docs: {
      description:
        'Disallow return type annotations containing types not required by returned expressions',
      requiresTypeChecking: true,
    },
    messages: {
      unnecessaryType: 'No returned expression requires this type.',
      widerType:
        'Every returned expression has a narrower type than this: {{types}}.',
    },
    schema: [
      {
        type: 'object',
        additionalProperties: false,
        properties: {
          checkWiderTypes: {
            type: 'boolean',
            description:
              'Whether to report types that are wider than the type that TypeScript would infer without the return type.',
          },
        },
      },
    ],
  },
  // eslint-disable-next-line @typescript-eslint/no-deprecated -- For compatibility with ESLint 8, see #12842
  defaultOptions: [{ checkWiderTypes: true }],
  create(context, [{ checkWiderTypes }]) {
    const services = getParserServices(context);
    const checker = services.program.getTypeChecker();
    const compilerOptions = services.program.getCompilerOptions();
    const isNoUncheckedIndexedAccess = tsutils.isCompilerOptionEnabled(
      compilerOptions,
      'noUncheckedIndexedAccess',
    );
    const isStrictNullChecks = tsutils.isStrictCompilerOptionEnabled(
      compilerOptions,
      'strictNullChecks',
    );

    // Interfaces that a type can satisfy without being an instance of them:
    // an array is also an `ArrayLike`.
    const structuralReaders = new Map([
      ['Array', getArrayElementType],
      ['ArrayLike', getArrayElementType],
      ['PromiseLike', getPromisedType],
      ['ReadonlyArray', getArrayElementType],
    ]);

    function getUnionMembers(type: TSESTree.TypeNode): TSESTree.TypeNode[] {
      return type.type === AST_NODE_TYPES.TSUnionType
        ? type.types.flatMap(getUnionMembers)
        : [type];
    }

    function isAnyOrUnknown(type: ts.Type): boolean {
      return isTypeAnyType(type) || isTypeUnknownType(type);
    }

    // Returns `null` when the types tell nothing about the returned values, as
    // `any`, `unknown` and `never` do. A value that is only ever `null` or
    // `undefined` is often the initial value of a variable or property that
    // TypeScript still narrows to it after a call assigned another value
    // (microsoft/TypeScript#9998).
    function getConstituents(types: readonly ts.Type[]): ts.Type[] | null {
      const constituents = types
        .flatMap(type => tsutils.unionConstituents(type))
        .filter(type => !isTypeNeverType(type));

      return constituents.some(isAnyOrUnknown) ||
        constituents.every(isNullableType)
        ? null
        : constituents;
    }

    function isReturnedTypeAssignableTo(
      returnedType: ts.Type,
      type: ts.Type,
    ): boolean {
      // TypeScript rejects an object literal with excess properties, but the
      // object is still a value of the type. Widening skips that check, but
      // can add `undefined` properties that an index signature rejects.
      return (
        checker.isTypeAssignableTo(returnedType, type) ||
        checker.isTypeAssignableTo(checker.getWidenedType(returnedType), type)
      );
    }

    /**
     * Whether a type declares a property of an object type, or any property
     * through an index signature.
     */
    function declaresPropertyOf(type: ts.Type, objectType: ts.Type): boolean {
      const names = objectType
        .getProperties()
        .map(property => property.escapedName);

      return tsutils
        .unionConstituents(type)
        .some(
          part =>
            checker.getIndexInfosOfType(part).length > 0 ||
            names.some(name => tsutils.getPropertyOfType(part, name) != null),
        );
    }

    // An async function awaits a returned promise before resolving with it.
    function getResolvedType(type: ts.Type, isAsync: boolean): ts.Type {
      return isAsync ? (checker.getAwaitedType(type) ?? type) : type;
    }

    /**
     * Whether a member is read through an index signature, like `values[0]`.
     * Its type only includes `undefined` under `noUncheckedIndexedAccess`.
     */
    function isUncheckedIndexedAccess(
      node: TSESTree.MemberExpression,
    ): boolean {
      const name = getStaticMemberAccessValue(node, context);

      return tsutils
        .unionConstituents(getConstrainedTypeAtLocation(services, node.object))
        .some(
          type =>
            checker.getIndexInfosOfType(type).length > 0 &&
            // A known name can belong to a declared member instead.
            (typeof name !== 'string' ||
              checker.getPropertyOfType(type, name) == null),
        );
    }

    // `values[0]?.name.length` ends at `?.` when `values[0]` is missing.
    function canShortCircuit(
      node: TSESTree.CallExpression | TSESTree.MemberExpression,
    ): boolean {
      const previous =
        node.type === AST_NODE_TYPES.CallExpression ? node.callee : node.object;

      if (node.optional) {
        return getUncheckedTypes(previous).some(isNullableType);
      }

      return (
        (previous.type === AST_NODE_TYPES.CallExpression ||
          previous.type === AST_NODE_TYPES.MemberExpression) &&
        canShortCircuit(previous)
      );
    }

    /**
     * The types of the values that an expression can produce although its type
     * does not include them: `values[0]` can be `undefined`.
     */
    function getUncheckedTypes(node: TSESTree.Expression): ts.Type[] {
      switch (node.type) {
        case AST_NODE_TYPES.CallExpression:
        case AST_NODE_TYPES.MemberExpression: {
          const canBeMissing =
            (node.type === AST_NODE_TYPES.MemberExpression &&
              isUncheckedIndexedAccess(node)) ||
            canShortCircuit(node);

          return canBeMissing ? [checker.getUndefinedType()] : [];
        }

        case AST_NODE_TYPES.AwaitExpression:
          return getUncheckedTypes(node.argument);

        case AST_NODE_TYPES.ChainExpression:
          return getUncheckedTypes(node.expression);

        case AST_NODE_TYPES.ConditionalExpression:
          return [
            ...getUncheckedTypes(node.consequent),
            ...getUncheckedTypes(node.alternate),
          ];

        case AST_NODE_TYPES.LogicalExpression: {
          const leftTypes = getUncheckedTypes(node.left);
          const rightTypes = getUncheckedTypes(node.right);
          // A missing left operand of `&&` is the result.
          if (node.operator === '&&') {
            return [...leftTypes, ...rightTypes];
          }

          // `??` and `||` use the right operand when the left one is missing.
          // TypeScript ignores its type if the left type is never missing.
          return [
            ...leftTypes.filter(type => !isNullableType(type)),
            ...(leftTypes.length > 0
              ? tsutils.unionConstituents(
                  services.getTypeAtLocation(node.right),
                )
              : []),
            ...rightTypes,
          ];
        }

        default:
          return [];
      }
    }

    function* getReferences(
      scope: TSESLint.Scope.Scope,
    ): Generator<TSESLint.Scope.Reference> {
      yield* scope.references;
      for (const childScope of scope.childScopes) {
        yield* getReferences(childScope);
      }
    }

    /**
     * TypeScript keeps a variable narrowed across function calls
     * (microsoft/TypeScript#9998). The narrowed type can only be relied on
     * when nothing but the current call of the function assigns the variable.
     */
    function canBeAssignedElsewhere(
      variable: TSESLint.Scope.Variable,
      functionScope: TSESLint.Scope.Scope,
    ): boolean {
      // A variable of an outer scope is shared with other calls of the function.
      const isShared = variable.scope.variableScope !== functionScope;

      return variable.references.some(
        reference =>
          reference.isWrite() &&
          !reference.init &&
          (isShared || reference.from.variableScope !== functionScope),
      );
    }

    /**
     * Returns the declared types of the returned variables whose narrowed
     * types cannot be relied on. Returns `null` when the function reads such a
     * narrowed type anywhere else, because any type in it can then depend on
     * that read.
     */
    function getDeclaredVariableTypes(
      node: FunctionNode,
      expressions: readonly TSESTree.Expression[],
    ): Map<TSESTree.Node, ts.Type> | null {
      const returnedNodes = new Set<TSESTree.Node>(expressions);
      const variableTypes = new Map<TSESTree.Node, ts.Type>();
      for (const { from, identifier, resolved } of getReferences(
        context.sourceCode.getScope(node),
      )) {
        if (
          resolved == null ||
          !canBeAssignedElsewhere(resolved, from.variableScope) ||
          // A global of the default library is not declared in the file.
          resolved.identifiers.length === 0
        ) {
          continue;
        }

        const declaredType = services.getTypeAtLocation(
          resolved.identifiers[0],
        );
        if (services.getTypeAtLocation(identifier) === declaredType) {
          continue;
        }
        if (!returnedNodes.has(identifier)) {
          return null;
        }
        variableTypes.set(identifier, declaredType);
      }

      return variableTypes;
    }

    function getReturnedTypes(
      node: FunctionNode,
      typeNode: TSESTree.TypeNode,
    ): { expressions: TSESTree.Expression[]; types: ts.Type[] } | null {
      const expressions: TSESTree.Expression[] = [];
      let canCompleteWithoutValue = false;
      if (node.body.type === AST_NODE_TYPES.BlockStatement) {
        // This flag is set when the end of the body is reachable according to
        // the syntax alone. The function then also returns `undefined`.
        canCompleteWithoutValue = tsutils.isNodeFlagSet(
          services.esTreeNodeToTSNodeMap.get(node),
          ts.NodeFlags.HasImplicitReturn,
        );
        for (const statement of walkStatements(node.body.body)) {
          if (statement.type !== AST_NODE_TYPES.ReturnStatement) {
            continue;
          }

          if (statement.argument == null) {
            canCompleteWithoutValue = true;
          } else {
            expressions.push(statement.argument);
          }
        }
      } else {
        expressions.push(node.body);
      }

      // A function that never returns a value shows nothing about its type.
      if (expressions.length === 0) {
        return null;
      }

      const variableTypes = getDeclaredVariableTypes(node, expressions);
      if (variableTypes == null) {
        return null;
      }

      const returnedTypes = expressions.map(
        expression =>
          variableTypes.get(expression) ??
          services.getTypeAtLocation(expression),
      );
      if (canCompleteWithoutValue) {
        returnedTypes.push(checker.getUndefinedType());
      }
      if (!isNoUncheckedIndexedAccess) {
        // The function type-checks without these values, so they only count
        // where the return type accepts them.
        const declaredType = getResolvedType(
          services.getTypeAtLocation(typeNode),
          node.async,
        );
        returnedTypes.push(
          ...expressions
            .flatMap(getUncheckedTypes)
            .filter(type =>
              checker.isTypeAssignableTo(
                getResolvedType(type, node.async),
                declaredType,
              ),
            ),
        );
      }

      const types = getConstituents(
        returnedTypes.map(type => getResolvedType(type, node.async)),
      );

      return types && { expressions, types };
    }

    function getArrayElementType(type: ts.Type): ts.Type | undefined {
      return checker.isArrayType(type) || checker.isTupleType(type)
        ? type.getNumberIndexType()
        : undefined;
    }

    function getPromisedType(type: ts.Type): ts.Type | undefined {
      return isPromiseLike(services.program, type)
        ? checker.getAwaitedType(type)
        : undefined;
    }

    // The return type of an async function is the global `Promise`.
    function getPromisedTypeNode(
      typeNode: TSESTree.TypeNode,
    ): TSESTree.TypeNode | undefined {
      if (typeNode.type !== AST_NODE_TYPES.TSTypeReference) {
        return undefined;
      }

      const symbol = services.getSymbolAtLocation(typeNode.typeName);

      return symbol?.name === 'Promise' &&
        isSymbolFromDefaultLibrary(services.program, symbol)
        ? typeNode.typeArguments?.params[0]
        : undefined;
    }

    function getTypeArgumentComponents(
      typeNode: TSESTree.TSTypeReference,
    ): TypeComponent[] {
      if (typeNode.typeArguments == null) {
        return [];
      }

      const symbol = services.getSymbolAtLocation(typeNode.typeName);
      const declaredType = services.getTypeAtLocation(typeNode);
      // The type arguments of a type alias have no fixed position in the type
      // that the alias produces, so only classes and interfaces are read.
      if (
        symbol == null ||
        !tsutils.isTypeReference(declaredType) ||
        checker.getDeclaredTypeOfSymbol(symbol) !== declaredType.target
      ) {
        return [];
      }

      const { target } = declaredType;
      // A class declared inside a generic function also takes the type
      // parameters of that function.
      const firstIndex = target.outerTypeParameters?.length ?? 0;
      const readStructurally = isSymbolFromDefaultLibrary(
        services.program,
        symbol,
      )
        ? structuralReaders.get(symbol.name)
        : undefined;

      return typeNode.typeArguments.params.map((typeArgument, index) => ({
        read: (type): ts.Type | undefined => {
          // A type argument that is only used as a method parameter type is
          // compared in both directions, so the two types are assignable to
          // each other. Removing a member would not narrow the declared type.
          if (checker.isTypeAssignableTo(declaredType, type)) {
            return undefined;
          }

          const typeArguments =
            tsutils.isTypeReference(type) && type.target === target
              ? checker.getTypeArguments(type)
              : undefined;

          return (
            typeArguments?.[firstIndex + index] ?? readStructurally?.(type)
          );
        },
        typeNode: typeArgument,
      }));
    }

    function getPropertyTypes(type: ts.Type): ts.Type[] | undefined {
      const types = [
        ...type
          .getProperties()
          .map(property => checker.getTypeOfSymbol(property)),
        ...checker.getIndexInfosOfType(type).map(info => info.type),
      ];

      return types.length > 0 ? types : undefined;
    }

    /**
     * The types written in the type arguments of a type alias for properties
     * of the type that the alias produces: `string` in
     * `Readonly<{ name: string }>` and in `Record<string, string>`.
     */
    function getAliasComponents(
      typeNode: TSESTree.TSTypeReference,
    ): TypeComponent[] {
      if (typeNode.typeArguments == null) {
        return [];
      }

      const declaredType = services.getTypeAtLocation(typeNode);
      const components = declaredType
        .getProperties()
        .flatMap((property): TypeComponent[] => {
          const declaration = property.getDeclarations()?.[0];
          if (
            declaration == null ||
            !ts.isPropertySignature(declaration) ||
            tsutils.isSymbolFlagSet(property, ts.SymbolFlags.Optional)
          ) {
            return [];
          }

          // A property of another file, or of a type declared elsewhere, has
          // no type written here that could be reported.
          const node = services.tsNodeToESTreeNodeMap.get(declaration) as
            TSESTree.TSPropertySignature | undefined;
          const propertyTypeNode = node?.typeAnnotation?.typeAnnotation;
          if (
            propertyTypeNode == null ||
            propertyTypeNode.range[0] < typeNode.range[0] ||
            propertyTypeNode.range[1] > typeNode.range[1] ||
            // The alias can give the property another type than the written one.
            checker.getTypeOfSymbol(property) !==
              services.getTypeAtLocation(propertyTypeNode)
          ) {
            return [];
          }

          return [
            {
              isWritable: !isPropertyReadonlyInType(
                declaredType,
                property,
                checker,
              ),
              read: (type): ts.Type | undefined =>
                getTypeOfPropertyOfName(checker, type, property.name),
              typeNode: propertyTypeNode,
            },
          ];
        });

      const symbol = services.getSymbolAtLocation(typeNode.typeName);
      // `Record<K, V>` gives every property the type `V`.
      if (
        symbol?.name === 'Record' &&
        isSymbolFromDefaultLibrary(services.program, symbol)
      ) {
        components.push(
          ...typeNode.typeArguments.params.slice(1).map(valueTypeNode => ({
            isWritable: true,
            read: getPropertyTypes,
            typeNode: valueTypeNode,
          })),
        );
      }

      return components;
    }

    function getComponents(
      typeNode: TSESTree.TypeNode | undefined,
    ): TypeComponent[] {
      switch (typeNode?.type) {
        case AST_NODE_TYPES.TSArrayType:
          return [
            { read: getArrayElementType, typeNode: typeNode.elementType },
          ];

        case AST_NODE_TYPES.TSTupleType: {
          const { elementTypes } = typeNode;

          return elementTypes.flatMap((element, index) => {
            const isNamed = element.type === AST_NODE_TYPES.TSNamedTupleMember;
            // `undefined` is always allowed for an optional element.
            if (isNamed && element.optional) {
              return [];
            }

            return [
              {
                read: (type): ts.Type | undefined => {
                  // In older TypeScript versions, a tuple type that is read
                  // through a constraint has an extra `this` type argument.
                  const types = tsutils.isTupleTypeReference(type)
                    ? checker
                        .getTypeArguments(type)
                        .slice(0, type.target.typeParameters?.length)
                    : [];

                  return types.length === elementTypes.length
                    ? types[index]
                    : undefined;
                },
                typeNode: isNamed ? element.elementType : element,
              },
            ];
          });
        }

        case AST_NODE_TYPES.TSTypeLiteral:
          return typeNode.members.flatMap(member => {
            // `undefined` is always allowed for an optional property.
            if (
              member.type !== AST_NODE_TYPES.TSPropertySignature ||
              member.computed ||
              member.optional ||
              member.typeAnnotation == null
            ) {
              return [];
            }

            const name =
              member.key.type === AST_NODE_TYPES.Identifier
                ? member.key.name
                : String(member.key.value);

            return [
              {
                isWritable: !member.readonly,
                read: (type): ts.Type | undefined =>
                  getTypeOfPropertyOfName(checker, type, name),
                typeNode: member.typeAnnotation.typeAnnotation,
              },
            ];
          });

        case AST_NODE_TYPES.TSTypeOperator:
          return typeNode.operator === 'readonly'
            ? getComponents(typeNode.typeAnnotation)
            : [];

        case AST_NODE_TYPES.TSTypeReference:
          return [
            ...getTypeArgumentComponents(typeNode),
            ...(checkWiderTypes === true ? getAliasComponents(typeNode) : []),
          ];

        default:
          return [];
      }
    }

    function readComponent(
      type: ts.Type,
      read: TypeComponent['read'],
    ): ReturnType<TypeComponent['read']> {
      const componentType = read(type);
      if (componentType != null) {
        return componentType;
      }

      const sourceTypes = type.isIntersection()
        ? type.types
        : type.isClassOrInterface()
          ? checker.getBaseTypes(type)
          : [];

      return findFirstResult(sourceTypes, sourceType =>
        readComponent(sourceType, read),
      );
    }

    /**
     * Reads one position of every returned type. Returns `null` when a returned
     * type does not have that position or shows nothing about it.
     */
    function getComponentTypes(
      returnedTypes: readonly ts.Type[],
      read: TypeComponent['read'],
    ): ts.Type[] | null {
      const componentTypes: ts.Type[] = [];
      for (const returnedType of returnedTypes) {
        const constraint =
          checker.getBaseConstraintOfType(returnedType) ?? returnedType;
        for (const type of tsutils.unionConstituents(constraint)) {
          const componentType = readComponent(type, read);
          if (componentType == null) {
            return null;
          }
          componentTypes.push(...[componentType].flat());
        }
      }

      return getConstituents(componentTypes);
    }

    function checkUnion(
      unionNode: TSESTree.TSUnionType,
      returnedTypes: readonly ts.Type[],
      isAwaited: boolean,
      literalTests: LiteralTests | undefined,
    ): void {
      const members = getUnionMembers(unionNode).map(typeNode => ({
        type: getResolvedType(services.getTypeAtLocation(typeNode), isAwaited),
        typeNode,
      }));
      // TypeScript can accept an object through several members together: each
      // property of an object literal has to be declared by one of them, and
      // `{ kind: 'a' | 'b' }` is assignable to `{ kind: 'a' } | { kind: 'b' }`.
      const sharedTypes = returnedTypes.filter(
        returnedType =>
          !members.some(member =>
            checker.isTypeAssignableTo(returnedType, member.type),
          ),
      );
      const unionType = getResolvedType(
        services.getTypeAtLocation(unionNode),
        isAwaited,
      );
      // No member can be removed when one of them is `any` or `unknown`, or
      // when a returned type needs several of them for another reason.
      if (
        members.some(member => isAnyOrUnknown(member.type)) ||
        !sharedTypes.every(
          type =>
            tsutils.isObjectType(type) &&
            checker.isTypeAssignableTo(type, unionType),
        )
      ) {
        return;
      }

      for (const member of members) {
        const widerMembers = members.filter(
          other =>
            other !== member &&
            checker.isTypeAssignableTo(member.type, other.type),
        );
        // Removing `'a'` from `'a' | string` does not narrow the union.
        if (
          widerMembers.some(
            other => !checker.isTypeAssignableTo(other.type, member.type),
          )
        ) {
          continue;
        }

        const acceptedTypes = returnedTypes.filter(
          returnedType =>
            isReturnedTypeAssignableTo(returnedType, member.type) ||
            // An object that TypeScript accepts through several members needs
            // each member that declares one of its properties.
            (sharedTypes.includes(returnedType) &&
              declaresPropertyOf(member.type, returnedType)),
        );
        if (acceptedTypes.length === 0) {
          context.report({
            node: member.typeNode,
            messageId: 'unnecessaryType',
          });
        } else if (widerMembers.length === 0) {
          // Narrowing one of two equivalent members would not narrow the union
          // either.
          checkTypeNode(
            member.typeNode,
            acceptedTypes,
            false,
            literalTests,
            false,
          );
        }
      }
    }

    function isWiderTypeKeyword(typeNode: TSESTree.TypeNode): boolean {
      return (
        typeNode.type === AST_NODE_TYPES.TSBigIntKeyword ||
        typeNode.type === AST_NODE_TYPES.TSBooleanKeyword ||
        typeNode.type === AST_NODE_TYPES.TSNumberKeyword ||
        typeNode.type === AST_NODE_TYPES.TSObjectKeyword ||
        typeNode.type === AST_NODE_TYPES.TSStringKeyword
      );
    }

    // `boolean` and `keyof T` are unions too, but no alias lists their members.
    function isUnionAlias(typeNode: TSESTree.TypeNode): boolean {
      if (typeNode.type !== AST_NODE_TYPES.TSTypeReference) {
        return false;
      }

      const type = services.getTypeAtLocation(typeNode);

      return (
        type.isUnion() &&
        // An enum is a union of its members.
        !type.types.some(part =>
          tsutils.isTypeFlagSet(part, ts.TypeFlags.EnumLiteral),
        ) &&
        (type.aliasSymbol?.getDeclarations() ?? []).some(
          declaration =>
            ts.isTypeAliasDeclaration(declaration) &&
            ts.isUnionTypeNode(declaration.type),
        )
      );
    }

    /**
     * Reports a reference to a type alias of a union when TypeScript would
     * infer a type that fits the union without one of its members.
     */
    function checkUnionAlias(
      typeNode: TSESTree.TypeNode,
      returnedTypes: readonly ts.Type[],
      isAwaited: boolean,
      literalTests: LiteralTests,
    ): void {
      // The union can decide the type of a returned expression. TypeScript
      // also widens a `unique symbol`, which the literal tests do not cover.
      if (
        literalTests.dependsOnReturnType ||
        returnedTypes.some(tsutils.isUniqueESSymbolType)
      ) {
        return;
      }

      const declaredType = getResolvedType(
        services.getTypeAtLocation(typeNode),
        isAwaited,
      );
      const inferredTypes = returnedTypes.map(type =>
        literalTests.returned(type, typeNode)
          ? type
          : checker.getBaseTypeOfLiteralType(type),
      );
      const isUnused = (member: ts.Type): boolean =>
        inferredTypes.every(
          type =>
            !checker.isTypeAssignableTo(type, member) &&
            !checker.isTypeAssignableTo(member, type),
        );

      if (
        inferredTypes.every(type =>
          checker.isTypeAssignableTo(type, declaredType),
        ) &&
        tsutils.unionConstituents(declaredType).some(isUnused)
      ) {
        reportWiderType(typeNode, inferredTypes);
      }
    }

    function containsCheckedType(
      typeNode: TSESTree.TypeNode,
      isWritable: boolean,
    ): boolean {
      return (
        (!isWritable &&
          (typeNode.type === AST_NODE_TYPES.TSUnionType ||
            (checkWiderTypes === true && isUnionAlias(typeNode)))) ||
        (checkWiderTypes === true && isWiderTypeKeyword(typeNode)) ||
        getComponents(typeNode).some(component =>
          containsCheckedType(
            component.typeNode,
            isWritable || component.isWritable === true,
          ),
        )
      );
    }

    function reportWiderType(
      typeNode: TSESTree.TypeNode,
      returnedTypes: readonly ts.Type[],
    ): void {
      const names = [
        ...new Set(returnedTypes.map(type => checker.typeToString(type))),
      ];
      // A long list is cut as TypeScript cuts a long union.
      const shown =
        names.length > 5
          ? [...names.slice(0, 5), `... ${names.length - 5} more ...`]
          : names;

      context.report({
        node: typeNode,
        messageId: 'widerType',
        data: { types: shown.join(' | ') },
      });
    }

    /**
     * Reports `string`, `number`, `bigint`, `boolean` and `object` when
     * TypeScript would infer a narrower type from the returned types.
     */
    function checkWiderType(
      typeNode: TSESTree.TypeNode,
      returnedTypes: readonly ts.Type[],
      keepsLiteral: LiteralTest,
    ): void {
      const declaredType = services.getTypeAtLocation(typeNode);
      if (typeNode.type === AST_NODE_TYPES.TSObjectKeyword) {
        const isNarrower = returnedTypes.every(returnedType => {
          const type =
            checker.getBaseConstraintOfType(returnedType) ?? returnedType;

          return (
            checker.isTypeAssignableTo(type, declaredType) &&
            !checker.isTypeAssignableTo(declaredType, type)
          );
        });
        if (isNarrower) {
          reportWiderType(typeNode, returnedTypes);
        }
        return;
      }

      const isNarrower = returnedTypes.every(
        type =>
          tsutils.isTypeFlagSet(type, ts.TypeFlags.Literal) &&
          checker.getBaseTypeOfLiteralType(type) === declaredType &&
          keepsLiteral(type, typeNode),
      );
      // `true` and `false` together are `boolean`.
      if (
        isNarrower &&
        !(
          returnedTypes.some(tsutils.isTrueLiteralType) &&
          returnedTypes.some(tsutils.isFalseLiteralType)
        )
      ) {
        reportWiderType(typeNode, returnedTypes);
      }
    }

    /**
     * Reports the union members written in a type that could be removed with
     * every returned type still assignable to it.
     */
    function checkTypeNode(
      typeNode: TSESTree.TypeNode,
      returnedTypes: readonly ts.Type[],
      isAwaited: boolean,
      literalTests: LiteralTests | undefined,
      isWritable: boolean,
    ): void {
      if (typeNode.type === AST_NODE_TYPES.TSUnionType) {
        // The callers can assign any member of the union to a property that
        // is not `readonly`.
        if (!isWritable) {
          checkUnion(typeNode, returnedTypes, isAwaited, literalTests);
        }
        return;
      }

      if (literalTests != null && isWiderTypeKeyword(typeNode)) {
        checkWiderType(typeNode, returnedTypes, literalTests.returned);
        return;
      }

      if (literalTests != null && !isWritable && isUnionAlias(typeNode)) {
        checkUnionAlias(typeNode, returnedTypes, isAwaited, literalTests);
        return;
      }

      for (const component of getComponents(typeNode)) {
        const componentTypes = getComponentTypes(returnedTypes, component.read);
        if (componentTypes != null) {
          checkTypeNode(
            component.typeNode,
            componentTypes,
            false,
            literalTests && { ...literalTests, returned: literalTests.nested },
            isWritable || component.isWritable === true,
          );
        }
      }
    }

    function isFreshLiteral(type: ts.Type): boolean {
      return tsutils.isFreshableType(type) && type.freshType === type;
    }

    /**
     * The expressions that an expression can evaluate to: the branches of
     * `a ? b : c`, or the operands of `a || b`.
     */
    function getResultExpressions(
      node: TSESTree.Expression,
    ): TSESTree.Expression[] {
      switch (node.type) {
        case AST_NODE_TYPES.ConditionalExpression:
          return [
            ...getResultExpressions(node.consequent),
            ...getResultExpressions(node.alternate),
          ];

        case AST_NODE_TYPES.LogicalExpression:
          return [
            ...getResultExpressions(node.left),
            ...getResultExpressions(node.right),
          ];

        case AST_NODE_TYPES.TSNonNullExpression:
        case AST_NODE_TYPES.TSSatisfiesExpression:
          return getResultExpressions(node.expression);

        default:
          return [node];
      }
    }

    /**
     * The type that a variable or a property was declared with. An index
     * signature declares the type of a property that has no declaration.
     * Returns `undefined` when the property is not known.
     */
    function getDeclaredType(
      node: TSESTree.Identifier | TSESTree.MemberExpression,
    ): ts.Type | undefined {
      if (node.type === AST_NODE_TYPES.MemberExpression && node.computed) {
        const name = getStaticMemberAccessValue(node, context);
        if (typeof name !== 'string') {
          return undefined;
        }

        return (
          getTypeOfPropertyOfName(
            checker,
            getConstrainedTypeAtLocation(services, node.object),
            name,
          ) ?? services.getTypeAtLocation(node)
        );
      }

      const symbol = services.getSymbolAtLocation(node);

      return symbol
        ? checker.getTypeOfSymbol(symbol)
        : services.getTypeAtLocation(node);
    }

    // The return type can decide what a generic call returns.
    function isGenericCall(node: TSESTree.CallExpression): boolean {
      return (
        checker.getResolvedSignature(services.esTreeNodeToTSNodeMap.get(node))
          ?.declaration?.typeParameters != null
      );
    }

    /**
     * Whether an expression gives the function one of the literal types as a
     * type that TypeScript does not widen when it infers a return type. It
     * widens the type of `'a'`, and of a `const` variable initialized with it.
     */
    function hasNonWideningLiteralType(
      node: TSESTree.Expression,
      literalTypes: readonly ts.Type[],
      isAwaited: boolean,
    ): boolean {
      switch (node.type) {
        case AST_NODE_TYPES.AwaitExpression:
          return hasNonWideningLiteralType(
            node.argument,
            literalTypes,
            isAwaited,
          );

        case AST_NODE_TYPES.ConditionalExpression:
          return (
            hasNonWideningLiteralType(
              node.consequent,
              literalTypes,
              isAwaited,
            ) ||
            hasNonWideningLiteralType(node.alternate, literalTypes, isAwaited)
          );

        // The left operand only gives some of its values.
        case AST_NODE_TYPES.LogicalExpression:
          return hasNonWideningLiteralType(node.right, literalTypes, isAwaited);

        case AST_NODE_TYPES.TSNonNullExpression:
        case AST_NODE_TYPES.TSSatisfiesExpression:
          return hasNonWideningLiteralType(
            node.expression,
            literalTypes,
            isAwaited,
          );

        default:
          break;
      }

      const types = tsutils
        .unionConstituents(
          getResolvedType(services.getTypeAtLocation(node), isAwaited),
        )
        .filter(type => literalTypes.includes(type));
      if (types.length === 0) {
        return false;
      }

      switch (node.type) {
        case AST_NODE_TYPES.CallExpression:
          return !isGenericCall(node);

        case AST_NODE_TYPES.Identifier:
        case AST_NODE_TYPES.MemberExpression: {
          const declaredType = getDeclaredType(node);
          // A type that narrowing produced from `string` is widened as well.
          const declaredTypes =
            declaredType == null
              ? []
              : tsutils
                  .unionConstituents(getResolvedType(declaredType, isAwaited))
                  .filter(type => !isFreshLiteral(type));

          return types.some(type => declaredTypes.includes(type));
        }

        case AST_NODE_TYPES.TSAsExpression:
        case AST_NODE_TYPES.TSTypeAssertion:
          return true;

        default:
          return false;
      }
    }

    /**
     * Whether TypeScript keeps the literal types of an expression that it
     * checks against a type: `[true]` is a `[true]`, and not a `boolean[]`,
     * when the return type is `[boolean]`.
     */
    function isLiteralContext(typeNode: TSESTree.TypeNode): boolean {
      let node = typeNode;
      while (node.parent.type === AST_NODE_TYPES.TSUnionType) {
        node = node.parent;
      }

      return tsutils
        .unionConstituents(services.getTypeAtLocation(node))
        .some(type =>
          tsutils.isTypeFlagSet(
            type,
            ts.TypeFlags.Literal | ts.TypeFlags.Instantiable,
          ),
        );
    }

    /** Whether the type of an expression can depend on the return type. */
    function isContextuallyTyped(node: TSESTree.Expression): boolean {
      switch (node.type) {
        case AST_NODE_TYPES.AwaitExpression:
          return isContextuallyTyped(node.argument);

        case AST_NODE_TYPES.CallExpression:
          return isGenericCall(node);

        case AST_NODE_TYPES.Identifier:
        case AST_NODE_TYPES.Literal:
        case AST_NODE_TYPES.MemberExpression:
        case AST_NODE_TYPES.TSAsExpression:
        case AST_NODE_TYPES.TSTypeAssertion:
          return false;

        default:
          return true;
      }
    }

    function getLiteralTests(
      expressions: readonly TSESTree.Expression[],
      returnedTypes: readonly ts.Type[],
      isAwaited: boolean,
    ): LiteralTests {
      // Without `strictNullChecks`, `null` and `undefined` are not part of
      // the return type that TypeScript infers.
      const inferredTypes = isStrictNullChecks
        ? returnedTypes
        : returnedTypes.filter(type => !isNullableType(type));
      // TypeScript widens the return type it infers when it is a single
      // literal type: `() => 'a'` returns `string`.
      const keepsReturned =
        new Set(inferredTypes).size > 1 ||
        expressions.some(expression =>
          hasNonWideningLiteralType(expression, inferredTypes, isAwaited),
        );
      const results = expressions.flatMap(getResultExpressions);
      const dependsOnReturnType = results.some(isContextuallyTyped);
      // `count && 1` has the type `0 | 1`, but it also evaluates to `NaN`.
      const hasNumberOperand = results.some(result =>
        tsutils
          .unionConstituents(services.getTypeAtLocation(result))
          .some(type => tsutils.isTypeFlagSet(type, ts.TypeFlags.Number)),
      );

      function isTrusted(type: ts.Type): boolean {
        return !(
          hasNumberOperand &&
          type.isNumberLiteral() &&
          type.value === 0
        );
      }

      return {
        dependsOnReturnType,
        nested: (type, typeNode) =>
          isTrusted(type) &&
          !(dependsOnReturnType && isLiteralContext(typeNode)),
        returned: type => keepsReturned && isTrusted(type),
      };
    }

    function hasBaseClassMember(
      memberNode:
        | TSESTree.AccessorProperty
        | TSESTree.MethodDefinition
        | TSESTree.PropertyDefinition,
    ): boolean {
      // A private name belongs to the class that declares it.
      if (memberNode.key.type === AST_NODE_TYPES.PrivateIdentifier) {
        return false;
      }

      const memberTsNode = services.esTreeNodeToTSNodeMap.get(
        memberNode,
      ) as ClassMemberDeclaration;
      const memberNameNode = memberTsNode.name;

      const classNode = memberTsNode.parent as ts.ClassLikeDeclaration;
      const heritageClauses = classNode.heritageClauses ?? [];
      if (heritageClauses.length === 0) {
        return false;
      }

      const memberSymbol = checker.getSymbolAtLocation(memberNameNode);
      if (memberSymbol == null) {
        return false;
      }
      const isNumericName = tsutils.isNumericPropertyName(memberSymbol.name);

      function hasApplicableIndexSignature(baseType: ts.Type): boolean {
        return checker.getIndexInfosOfType(baseType).some(({ keyType }) => {
          // `0` and `'0'` are keys of a string and of a number index signature.
          if (
            isNumericName &&
            tsutils.isTypeFlagSet(
              keyType,
              ts.TypeFlags.String | ts.TypeFlags.Number,
            )
          ) {
            return true;
          }

          if (ts.isComputedPropertyName(memberNameNode)) {
            return checker.isTypeAssignableTo(
              checker.getTypeAtLocation(memberNameNode.expression),
              keyType,
            );
          }

          // A name that is not computed has no type to compare. It cannot
          // match a number or a symbol key, and it is assumed to match any
          // other key, such as a template literal type.
          return !tsutils.isTypeFlagSet(
            keyType,
            ts.TypeFlags.Number | ts.TypeFlags.ESSymbol,
          );
        });
      }

      const isStaticMember = memberNode.static;
      for (const heritageClause of heritageClauses) {
        if (
          isStaticMember &&
          heritageClause.token === ts.SyntaxKind.ImplementsKeyword
        ) {
          continue;
        }

        for (const baseTypeNode of heritageClause.types) {
          const baseType = checker.getTypeAtLocation(
            isStaticMember ? baseTypeNode.expression : baseTypeNode,
          );
          if (
            tsutils.getPropertyOfType(baseType, memberSymbol.escapedName) !=
            null
          ) {
            return true;
          }

          if (!isStaticMember && hasApplicableIndexSignature(baseType)) {
            return true;
          }
        }
      }

      return false;
    }

    /**
     * A member that overrides or implements another one has to be assignable
     * to it, so the return type of a member of a base class is also a
     * contract for those members.
     */
    function mayBeOverridden(
      memberNode:
        | TSESTree.AccessorProperty
        | TSESTree.MethodDefinition
        | TSESTree.PropertyDefinition,
    ): boolean {
      if (
        memberNode.accessibility === 'private' ||
        memberNode.key.type === AST_NODE_TYPES.PrivateIdentifier
      ) {
        return false;
      }

      const classNode = memberNode.parent.parent;

      return (
        classNode.abstract ||
        context.sourceCode
          .getDeclaredVariables(classNode)
          .some(variable =>
            variable.references.some(
              ({ identifier: { parent } }) =>
                parent.type === AST_NODE_TYPES.ClassDeclaration ||
                parent.type === AST_NODE_TYPES.ClassExpression ||
                parent.type === AST_NODE_TYPES.TSClassImplements ||
                parent.type === AST_NODE_TYPES.TSInterfaceHeritage,
            ),
          )
      );
    }

    /** Whether a function is the getter of a property with such a setter. */
    function hasSetter(
      node: FunctionNode,
      test: (setter: ts.SetAccessorDeclaration) => boolean,
    ): boolean {
      if (
        (node.parent.type !== AST_NODE_TYPES.MethodDefinition &&
          node.parent.type !== AST_NODE_TYPES.Property) ||
        node.parent.kind !== 'get'
      ) {
        return false;
      }

      const getterTsNode = services.esTreeNodeToTSNodeMap.get(
        node.parent,
      ) as ts.GetAccessorDeclaration;

      return (
        checker
          .getSymbolAtLocation(getterTsNode.name)
          ?.declarations?.some(
            declaration =>
              ts.isSetAccessorDeclaration(declaration) && test(declaration),
          ) === true
      );
    }

    /**
     * Whether every signature that a function is checked against returns
     * `void`, `unknown` or `any`.
     */
    function acceptsAnyReturnedValue(
      node: TSESTree.ArrowFunctionExpression | TSESTree.FunctionExpression,
    ): boolean {
      let contextualTypes = [services.getContextualType(node)];
      if (node.parent.type === AST_NODE_TYPES.Property && node.parent.method) {
        // A method is checked against a property of the type of its object.
        const objectType = services.getContextualType(node.parent.parent);
        const name = getStaticMemberAccessValue(node.parent, context);
        contextualTypes =
          objectType != null && typeof name === 'string'
            ? tsutils
                .unionConstituents(objectType)
                .map(type => getTypeOfPropertyOfName(checker, type, name))
            : [];
      }
      const signatures = contextualTypes.flatMap(type =>
        type == null ? [] : tsutils.getCallSignaturesOfType(type),
      );

      return (
        signatures.length > 0 &&
        signatures.every(signature =>
          tsutils.isTypeFlagSet(
            signature.getReturnType(),
            ts.TypeFlags.Any | ts.TypeFlags.Unknown | ts.TypeFlags.Void,
          ),
        )
      );
    }

    function shouldSkipFunction(node: FunctionNode): boolean {
      if (node.generator) {
        return true;
      }

      if (node.type === AST_NODE_TYPES.FunctionDeclaration) {
        return hasOverloadSignatures(node, context);
      }

      if (
        node.parent.type === AST_NODE_TYPES.AccessorProperty ||
        node.parent.type === AST_NODE_TYPES.MethodDefinition ||
        node.parent.type === AST_NODE_TYPES.PropertyDefinition
      ) {
        if (
          node.parent.decorators.length > 0 ||
          node.parent.parent.parent.decorators.length > 0 ||
          node.parent.override ||
          mayBeOverridden(node.parent) ||
          (node.parent.type === AST_NODE_TYPES.MethodDefinition &&
            hasOverloadSignatures(node.parent, context))
        ) {
          return true;
        }

        if (hasBaseClassMember(node.parent)) {
          return true;
        }
      }

      // A setter parameter without a type annotation takes the return type of
      // the getter, so that type also describes what can be assigned.
      if (
        hasSetter(node, setter =>
          setter.parameters.every(parameter => parameter.type == null),
        )
      ) {
        return true;
      }

      // The return type can be part of what a contextual type requires, unless
      // that type accepts any returned value.
      if (checkWiderTypes === true && acceptsAnyReturnedValue(node)) {
        return false;
      }

      if (
        node.parent.type === AST_NODE_TYPES.Property &&
        services.getContextualType(node.parent.parent) != null
      ) {
        return true;
      }

      return services.getContextualType(node) != null;
    }

    function checkFunction(node: FunctionNode): void {
      const returnType = node.returnType?.typeAnnotation;
      if (returnType == null) {
        return;
      }

      const typeNode = node.async
        ? getPromisedTypeNode(returnType)
        : returnType;
      if (
        typeNode == null ||
        !containsCheckedType(typeNode, false) ||
        shouldSkipFunction(node)
      ) {
        return;
      }

      const returned = getReturnedTypes(node, typeNode);
      if (returned == null) {
        return;
      }

      checkTypeNode(
        typeNode,
        returned.types,
        node.async,
        // A getter and its setter usually share one type, as a property does.
        checkWiderTypes === true && !hasSetter(node, () => true)
          ? getLiteralTests(returned.expressions, returned.types, node.async)
          : undefined,
        false,
      );
    }

    return defineRuleListener({
      ArrowFunctionExpression: checkFunction,
      FunctionDeclaration: checkFunction,
      FunctionExpression: checkFunction,
    });
  },
});
